import {routes} from "@lodestar/api";
import {ChainForkConfig} from "@lodestar/config";
import {CheckpointWithHex} from "@lodestar/fork-choice";
import {ForkAll, ForkSeq, GENESIS_SLOT, SLOTS_PER_EPOCH, isForkPostGloas} from "@lodestar/params";
import {RequestError, RequestErrorCode} from "@lodestar/reqresp";
import {computeTimeAtSlot, getBlockProposerSignatureSet} from "@lodestar/state-transition";
import {RootHex, SignedBeaconBlock, Slot, gloas} from "@lodestar/types";
import {Logger, fromHex, isErrorAborted, prettyPrintIndices, pruneSetToMax, sleep, toRootHex} from "@lodestar/utils";
import {isBlockInputColumns} from "../chain/blocks/blockInput/blockInput.js";
import {BlockInputSource, IBlockInput} from "../chain/blocks/blockInput/types.js";
import {PayloadError, PayloadErrorCode} from "../chain/blocks/importExecutionPayload.js";
import {PayloadEnvelopeInput, PayloadEnvelopeInputSource} from "../chain/blocks/payloadEnvelopeInput/index.js";
import {
  BlockError,
  BlockErrorCode,
  DataColumnSidecarErrorCode,
  DataColumnSidecarValidationError,
  ExecutionPayloadEnvelopeError,
  ExecutionPayloadEnvelopeErrorCode,
} from "../chain/errors/index.js";
import {ChainEvent, ChainEventData, IBeaconChain} from "../chain/index.js";
import {validateGloasBlockDataColumnSidecars} from "../chain/validation/dataColumnSidecar.js";
import {validateGossipExecutionPayloadEnvelope} from "../chain/validation/executionPayloadEnvelope.js";
import {Metrics} from "../metrics/index.js";
import {INetwork, NetworkEvent, NetworkEventData, PeerAction, prettyPrintPeerIdStr} from "../network/index.js";
import {PeerSyncMeta} from "../network/peers/peersData.js";
import {MAX_PEERS_PER_ROOT} from "../network/processor/constants.js";
import {ClockEvent} from "../util/clock.js";
import {PeerIdStr} from "../util/peerId.js";
import {shuffle} from "../util/shuffle.js";
import {sortBy} from "../util/sortBy.js";
import {wrapError} from "../util/wrapError.js";
import {MAX_CONCURRENT_REQUESTS} from "./constants.js";
import {SyncOptions} from "./options.js";
import {
  BlockInputSyncCacheItem,
  DeferredPayloadResult,
  DownloadResult,
  DroppedItemReason,
  FetchResult,
  PayloadSyncCacheItem,
  PendingBlockInput,
  PendingBlockInputStatus,
  PendingBlockType,
  PendingPayloadEnvelope,
  PendingPayloadInput,
  PendingPayloadInputStatus,
  PendingPayloadRootHex,
  getBlockInputSyncCacheItemRootHex,
  getBlockInputSyncCacheItemSlot,
  getPayloadSyncCacheItemRootHex,
  getPayloadSyncCacheItemSlot,
  isPendingBlockInput,
  isPendingPayloadEnvelope,
  isPendingPayloadInput,
} from "./types.js";
import {DownloadByRootError, DownloadByRootErrorCode, downloadByRoot} from "./utils/downloadByRoot.js";
import {getAllDescendantBlocks, getUnknownAndAncestorBlocks} from "./utils/pendingBlocksTree.js";
import {getRateLimitedUntilMs} from "./utils/rateLimit.js";

const MAX_ATTEMPTS_PER_BLOCK = 5;
const MAX_KNOWN_BAD_BLOCKS = 500;
const MAX_PENDING_BLOCKS = 100;
/**
 * A failed download is retried after this delay, doubling per failure up to one slot.
 */
const DOWNLOAD_RETRY_BASE_MS = 1_000;
/**
 * Requests per peer per window, half the BeaconBlocksByRoot quota peers enforce, they disconnect a peer that exceeds it.
 */
const MAX_REQUESTS_PER_PEER = 64;
const MAX_SPECULATIVE_REQUESTS_PER_PEER = 16;
const REQUESTS_PER_PEER_WINDOW_MS = 10_000;
/**
 * A pending payload without slot can only stay at most 2 epochs.
 */
const PRUNE_UNRESOLVED_SLOT_EPOCHS = 2;

/**
 * Poll pending payloads of the current slot this often, between PAYLOAD_DUE and the end of the slot.
 */
export const PAYLOAD_POLL_INTERVAL_MS = 1_000;

type AdvancePendingBlockResult =
  | "ready"
  | "queued_block"
  | "queued_parent_block"
  | "queued_parent_payload"
  | "blocked"
  | "removed";

class UnknownBlockRateLimitedError extends Error {
  constructor(
    message: string,
    /** Earliest backoff expiry seen when the download was deferred, it is retried once that has passed */
    readonly retryAt: number
  ) {
    super(message);
    this.name = "UnknownBlockRateLimitedError";
  }
}

/**
 * BlockInputSync is a class that handles ReqResp to find blocks and data related to a specific blockRoot.  The
 * blockRoot may have been found via object gossip, or the API.  Gossip objects that can trigger a search are block,
 * blobs, columns, attestations, etc.  In the case of blocks and data this is generally during the current slot but
 * can also be for items that are received late but are not fully verified and thus not in fork-choice (old blocks on
 * an unknown fork). It can also be triggered via an attestation (or sync committee message or any other item that
 * gets gossiped) that references a blockRoot that is not in fork-choice.  In rare (and realistically should not happen)
 * situations it can get triggered via the API when the validator attempts to publish a block, attestation, aggregate
 * and proof or a sync committee contribution that has unknown information included (parentRoot for instance).
 *
 * The goal of the class is to make sure that all information that is necessary for import into fork-choice is pulled
 * from peers so that the block and data can be processed, and thus the object that triggered the search can be
 * referenced and validated.
 *
 * The most common case for this search is a set of block/data that comes across gossip for the current slot, during
 * normal chain operation, but not everything was received before the gossip cutoff window happens so it is necessary
 * to pull remaining data via req/resp so that fork-choice can be updated prior to making an attestation for the
 * current slot.
 *
 * Event sources for old UnknownBlock
 *
 * - publishBlock
 * - gossipHandlers
 * - searchUnknownBlock
 *    = produceSyncCommitteeContribution
 *    = validateGossipFnRetryUnknownRoot
 *        * submitPoolAttestationsV2
 *        * publishAggregateAndProofsV2
 *    = onPendingGossipsubMessage
 *        * NetworkEvent.pendingGossipsubMessage
 *            - onGossipsubMessage
 */
export class BlockInputSync {
  /**
   * block RootHex -> PendingBlock. To avoid finding same root at the same time
   */
  private readonly pendingBlocks = new Map<RootHex, BlockInputSyncCacheItem>();
  // Payload sync is keyed by beacon block root as well, so block and payload queues can unblock each other.
  private readonly pendingPayloads = new Map<RootHex, PayloadSyncCacheItem>();
  private readonly knownBadBlocks = new Set<RootHex>();
  private readonly maxPendingBlocks;
  private subscribedToNetworkEvents = false;
  private peerBalancer: UnknownBlockPeerBalancer;
  private rateLimitBackoffTimeout: NodeJS.Timeout | undefined;
  private downloadRetryTimeout: NodeJS.Timeout | undefined;
  private downloadRetryAtMs: number | undefined;
  /**
   * Search unknown payload starting at PAYLOAD_DUE_BPS.
   */
  private readonly deferredPayloadRoots = new Map<RootHex, {slot: Slot; source: BlockInputSource; peer?: PeerIdStr}>();
  private payloadPollAbortController: AbortController | undefined;

  constructor(
    private readonly config: ChainForkConfig,
    private readonly network: INetwork,
    private readonly chain: IBeaconChain,
    private readonly logger: Logger,
    private readonly metrics: Metrics | null,
    private readonly opts?: SyncOptions
  ) {
    this.maxPendingBlocks = opts?.maxPendingBlocks ?? MAX_PENDING_BLOCKS;
    this.peerBalancer = new UnknownBlockPeerBalancer();

    if (metrics) {
      metrics.blockInputSync.pendingBlocks.addCollect(() =>
        metrics.blockInputSync.pendingBlocks.set(this.pendingBlocks.size)
      );
      metrics.blockInputSync.pendingPayloads.addCollect(() =>
        metrics.blockInputSync.pendingPayloads.set(this.pendingPayloads.size)
      );
      metrics.blockInputSync.knownBadBlocks.addCollect(() =>
        metrics.blockInputSync.knownBadBlocks.set(this.knownBadBlocks.size)
      );
    }
  }

  subscribeToNetwork(): void {
    if (this.opts?.disableBlockInputSync) {
      this.logger.verbose("BlockInputSync disabled by disableBlockInputSync option.");
      return;
    }

    // cannot chain to the above if or the log will be incorrect
    if (!this.subscribedToNetworkEvents) {
      this.logger.verbose("BlockInputSync enabled.");
      this.chain.emitter.on(ChainEvent.unknownBlockRoot, this.onUnknownBlockRoot);
      this.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRoot, this.onUnknownEnvelopeBlockRoot);
      this.chain.emitter.on(ChainEvent.unknownEnvelopeBlockRootSlot, this.onUnknownEnvelopeBlockRootSlot);
      this.chain.emitter.on(ChainEvent.incompleteBlockInput, this.onIncompleteBlockInput);
      this.chain.emitter.on(ChainEvent.incompletePayloadEnvelope, this.onIncompletePayloadEnvelope);
      this.chain.emitter.on(ChainEvent.blockUnknownParent, this.onUnknownParent);
      this.chain.emitter.on(ChainEvent.forkChoiceFinalized, this.pruneFinalized);
      this.chain.emitter.on(routes.events.EventType.block, this.onBlockImported);
      this.chain.emitter.on(routes.events.EventType.executionPayload, this.onPayloadImported);
      this.network.events.on(NetworkEvent.peerConnected, this.onPeerConnected);
      this.network.events.on(NetworkEvent.peerDisconnected, this.onPeerDisconnected);
      this.chain.clock.on(ClockEvent.slot, this.startPayloadPollAtSlot);
      this.chain.clock.on(ClockEvent.slot, this.pruneUnresolvedBlocks);

      // Seed the balancer with peers that connected before we subscribed
      for (const peerId of this.network.getConnectedPeers()) {
        try {
          this.peerBalancer.onPeerConnected(peerId, this.network.getConnectedPeerSyncMeta(peerId));
        } catch (e) {
          this.logger.debug("Failed to seed connected peer into BlockInputSync balancer", {peerId}, e as Error);
        }
      }

      this.subscribedToNetworkEvents = true;
      // we subscribe mid-slot, and a root can be deferred at any point in the slot, so start this
      // slot's loop now instead of waiting for the next ClockEvent.slot
      this.startPayloadPollAtSlot(this.chain.clock.currentSlot);
    }
  }

  unsubscribeFromNetwork(): void {
    this.logger.verbose("BlockInputSync disabled.");
    this.clearRateLimitBackoffTimer();
    this.clearDownloadRetryTimer();
    this.chain.clock.off(ClockEvent.slot, this.startPayloadPollAtSlot);
    this.chain.clock.off(ClockEvent.slot, this.pruneUnresolvedBlocks);
    this.payloadPollAbortController?.abort();
    this.payloadPollAbortController = undefined;
    this.deferredPayloadRoots.clear();
    this.chain.emitter.off(ChainEvent.unknownBlockRoot, this.onUnknownBlockRoot);
    this.chain.emitter.off(ChainEvent.unknownEnvelopeBlockRoot, this.onUnknownEnvelopeBlockRoot);
    this.chain.emitter.off(ChainEvent.unknownEnvelopeBlockRootSlot, this.onUnknownEnvelopeBlockRootSlot);
    this.chain.emitter.off(ChainEvent.incompleteBlockInput, this.onIncompleteBlockInput);
    this.chain.emitter.off(ChainEvent.incompletePayloadEnvelope, this.onIncompletePayloadEnvelope);
    this.chain.emitter.off(ChainEvent.blockUnknownParent, this.onUnknownParent);
    this.chain.emitter.off(ChainEvent.forkChoiceFinalized, this.pruneFinalized);
    this.chain.emitter.off(routes.events.EventType.block, this.onBlockImported);
    this.chain.emitter.off(routes.events.EventType.executionPayload, this.onPayloadImported);
    this.network.events.off(NetworkEvent.peerConnected, this.onPeerConnected);
    this.network.events.off(NetworkEvent.peerDisconnected, this.onPeerDisconnected);
    this.peerBalancer.clear();
    this.subscribedToNetworkEvents = false;
  }

  close(): void {
    this.unsubscribeFromNetwork();
  }

  isSubscribedToNetwork(): boolean {
    return this.subscribedToNetworkEvents;
  }

  /**
   * Process an unknownBlock event and register the block in `pendingBlocks` Map.
   */
  private onUnknownBlockRoot = (data: ChainEventData[ChainEvent.unknownBlockRoot]): void => {
    try {
      const isNewRoot = this.addByRootHex(data.rootHex, data.peer);
      // A retained entry (an earlier download failed, #10018) is not new but still needs a retry pass.
      if (this.pendingBlocks.get(data.rootHex)?.status === PendingBlockInputStatus.pending) {
        this.triggerUnknownBlockSearch();
      }
      if (isNewRoot) {
        this.metrics?.blockInputSync.requests.inc({type: PendingBlockType.UNKNOWN_BLOCK_ROOT});
        this.metrics?.blockInputSync.source.inc({source: data.source});
      }
    } catch (e) {
      this.logger.debug("Error handling unknownBlockRoot event", {}, e as Error);
    }
  };

  /**
   * Process an unknownBlockInput event and register the block in `pendingBlocks` Map.
   */
  private onIncompleteBlockInput = (data: ChainEventData[ChainEvent.incompleteBlockInput]): void => {
    try {
      this.addByBlockInput(data.blockInput, data.peer);
      this.triggerUnknownBlockSearch();
      this.metrics?.blockInputSync.requests.inc({type: PendingBlockType.INCOMPLETE_BLOCK_INPUT});
      this.metrics?.blockInputSync.source.inc({source: data.source});
    } catch (e) {
      this.logger.debug("Error handling incompleteBlockInput event", {}, e as Error);
    }
  };

  private onUnknownEnvelopeBlockRoot = (data: ChainEventData[ChainEvent.unknownEnvelopeBlockRoot]): void => {
    try {
      const isNewRoot = this.addByPayloadRootHex(data.rootHex, data.peer, this.resolvePayloadSlot(data.rootHex));
      if (isNewRoot) {
        this.triggerUnknownBlockSearch();
        this.metrics?.blockInputSync.requests.inc({type: PendingBlockType.UNKNOWN_PAYLOAD_BLOCK_ROOT});
        this.metrics?.blockInputSync.payloadSource.inc({source: data.source});
      }
    } catch (e) {
      this.logger.debug("Error handling unknownEnvelopeBlockRoot event", {}, e as Error);
    }
  };

  private onUnknownEnvelopeBlockRootSlot = (data: ChainEventData[ChainEvent.unknownEnvelopeBlockRootSlot]): void => {
    try {
      if (data.slot === this.chain.clock.currentSlot) {
        // we receive the optimistic search, the poll loop searches it at PAYLOAD_DUE or on its next
        // tick. If that loop already returned - every root it watched was imported - this root waits
        // for the next slot, where startPayloadPollAtSlot moves it to pendingPayloads. That is not the normal
        // scenario, and in a forking condition it only delays the search of the extra root
        const deferred = this.deferredPayloadRoots.get(data.rootHex);
        if (deferred === undefined) {
          this.deferredPayloadRoots.set(data.rootHex, {slot: data.slot, source: data.source, peer: data.peer});
        } else if (deferred.peer === undefined) {
          deferred.peer = data.peer;
        }
        return;
      }

      const isNewRoot = this.addByPayloadRootHex(data.rootHex, data.peer, data.slot);
      if (isNewRoot) {
        this.triggerUnknownBlockSearch();
        this.metrics?.blockInputSync.requests.inc({type: PendingBlockType.UNKNOWN_PAYLOAD_BLOCK_ROOT_SLOT});
        this.metrics?.blockInputSync.payloadSource.inc({source: data.source});
      }
    } catch (e) {
      this.logger.debug("Error handling unknownEnvelopeBlockRootSlot event", {}, e as Error);
    }
  };

  private onIncompletePayloadEnvelope = (data: ChainEventData[ChainEvent.incompletePayloadEnvelope]): void => {
    try {
      const isNewRoot = this.addByPayloadInput(data.payloadInput, data.peer);
      const pendingPayload = this.pendingPayloads.get(data.payloadInput.blockRootHex);
      if (
        pendingPayload &&
        pendingPayload.status !== PendingPayloadInputStatus.fetching &&
        pendingPayload.status !== PendingPayloadInputStatus.processing
      ) {
        this.triggerUnknownBlockSearch();
      }
      if (isNewRoot) {
        this.metrics?.blockInputSync.requests.inc({type: PendingBlockType.INCOMPLETE_PAYLOAD_ENVELOPE});
        this.metrics?.blockInputSync.payloadSource.inc({source: data.source});
      }
    } catch (e) {
      this.logger.debug("Error handling incompletePayloadEnvelope event", {}, e as Error);
    }
  };

  /**
   * Process an unknownBlockParent event and register the block in `pendingBlocks` Map.
   */
  private onUnknownParent = (data: ChainEventData[ChainEvent.blockUnknownParent]): void => {
    try {
      const missingDependency = this.getMissingBlockDependency(data.blockInput);
      if (missingDependency.kind === "invalidParentPayload") {
        this.addByBlockInput(data.blockInput, data.peer);

        const pendingBlock = this.pendingBlocks.get(data.blockInput.blockRootHex);
        if (pendingBlock && isPendingBlockInput(pendingBlock)) {
          this.logger.debug("Ignoring block with conflicting parent payload hash", {
            slot: pendingBlock.blockInput.slot,
            root: pendingBlock.blockInput.blockRootHex,
            parentRoot: missingDependency.parentRootHex,
            parentBlockHash: missingDependency.parentBlockHashHex,
          });
          this.removeAndDownScoreAllDescendants(pendingBlock, DroppedItemReason.invalidParentPayload);
        }
        return;
      }

      if (missingDependency.kind === "parentPayload") {
        this.addByPayloadRootHex(missingDependency.rootHex, data.peer, missingDependency.slot);
      } else if (missingDependency.kind === "parentBlock") {
        this.addByRootHex(missingDependency.rootHex, data.peer);
      }
      this.addByBlockInput(data.blockInput, data.peer);
      if (data.source === BlockInputSource.gossip) {
        this.limitRetainedBlocks(data.blockInput, data.peer);
      }
      this.triggerUnknownBlockSearch();
      this.metrics?.blockInputSync.requests.inc({type: PendingBlockType.UNKNOWN_PARENT});
      this.metrics?.blockInputSync.source.inc({source: data.source});
    } catch (e) {
      this.logger.debug("Error handling unknownParent event", {}, e as Error);
    }
  };

  private onBlockImported = (): void => {
    if (this.pendingPayloads.size > 0) {
      this.triggerUnknownBlockSearch();
    }
  };

  private onPayloadImported = ({
    blockRoot,
  }: routes.events.EventData[routes.events.EventType.executionPayload]): void => {
    this.pendingPayloads.delete(blockRoot);
    this.triggerUnknownBlockSearch();
  };

  /**
   * Drop pending payloads and blocks that fell below the finalized slot.
   * See https://github.com/ChainSafe/lodestar/issues/9800
   */
  private pruneFinalized = (checkpoint: CheckpointWithHex): void => {
    // Use the actual finalized block slot, not computeStartSlotAtEpoch(checkpoint.epoch)
    // because the payload at the finalized block is not finalized
    const finalizedSlot = this.chain.forkChoice.getFinalizedBlock().slot;
    const nowSec = Date.now() / 1000;
    const slotDurationMs = this.config.getSlotDurationMs(this.config.getForkName(this.chain.clock.currentSlot));
    const maxSecInCache = (PRUNE_UNRESOLVED_SLOT_EPOCHS * SLOTS_PER_EPOCH * slotDurationMs) / 1000;

    let belowFinalizedPayloads = 0;
    let agedOutPayloads = 0;
    let unresolvedSlotPayloads = 0;

    for (const [rootHex, payload] of this.pendingPayloads) {
      // Last-effort resolve for a slot-less PendingPayloadRootHex, and store it back for later passes.
      if (!isPendingPayloadInput(payload) && !isPendingPayloadEnvelope(payload) && payload.slot === undefined) {
        payload.slot = this.resolvePayloadSlot(rootHex);
        if (payload.slot === undefined) {
          // Still unresolvable: age it out so the MAX_PENDING_BLOCKS cap cannot stay saturated.
          if (nowSec - payload.timeAddedSec > maxSecInCache) {
            this.pendingPayloads.delete(rootHex);
            agedOutPayloads++;
          } else {
            unresolvedSlotPayloads++;
            this.logger.debug("BlockInputSync.pruneFinalized: pending payload with unresolved slot", {
              root: rootHex,
              finalizedSlot,
            });
          }
          continue;
        }
      }

      const slot = getPayloadSyncCacheItemSlot(payload);
      if (typeof slot === "number" && slot < finalizedSlot) {
        this.pendingPayloads.delete(rootHex);
        belowFinalizedPayloads++;
      }
    }

    let belowFinalizedBlocks = 0;
    let agedOutBlocks = 0;
    for (const [rootHex, block] of this.pendingBlocks) {
      const slot = getBlockInputSyncCacheItemSlot(block);
      if (typeof slot !== "number") {
        // we may not be able to download a root, hence there is no slot for it
        if (nowSec - block.timeAddedSec > maxSecInCache) {
          this.pendingBlocks.delete(rootHex);
          agedOutBlocks++;
        }
        continue;
      }
      if (slot < finalizedSlot) {
        this.pendingBlocks.delete(rootHex);
        belowFinalizedBlocks++;
      }
    }

    if (belowFinalizedPayloads > 0) {
      this.metrics?.blockInputSync.removedPayloads.inc(
        {reason: DroppedItemReason.belowFinalized},
        belowFinalizedPayloads
      );
    }
    if (agedOutPayloads > 0) {
      this.metrics?.blockInputSync.removedPayloads.inc({reason: DroppedItemReason.agedOut}, agedOutPayloads);
    }
    if (belowFinalizedBlocks > 0) {
      this.metrics?.blockInputSync.removedBlocks.inc({reason: DroppedItemReason.belowFinalized}, belowFinalizedBlocks);
    }
    if (agedOutBlocks > 0) {
      this.metrics?.blockInputSync.removedBlocks.inc({reason: DroppedItemReason.agedOut}, agedOutBlocks);
    }

    this.logger.debug("BlockInputSync.pruneFinalized dropped stale pending items", {
      finalizedSlot,
      finalizedRoot: checkpoint.rootHex,
      belowFinalizedPayloads,
      agedOutPayloads,
      belowFinalizedBlocks,
      agedOutBlocks,
      unresolvedSlotPayloads,
    });
  };

  private addByRootHex = (rootHex: RootHex, peerIdStr?: PeerIdStr): boolean => {
    if (this.knownBadBlocks.has(rootHex)) {
      this.logger.debug("Ignoring known bad block root", {root: rootHex, peerIdStr: peerIdStr ?? "unknown peer"});
      return false;
    }

    let pendingBlock = this.pendingBlocks.get(rootHex);
    let added = false;
    if (!pendingBlock) {
      pendingBlock = {
        status: PendingBlockInputStatus.pending,
        rootHex: rootHex,
        peerIdStrings: new Set(),
        peersWithoutBlock: new Set(),
        timeAddedSec: Date.now() / 1000,
      };
      this.pendingBlocks.set(rootHex, pendingBlock);
      added = true;

      this.logger.verbose("Added new rootHex to BlockInputSync.pendingBlocks", {
        root: pendingBlock.rootHex,
        peerIdStr: peerIdStr ?? "unknown peer",
      });
    }

    // bound peers tracked per root: propagationSource is recorded pre-validation, so cap the set (#9923).
    // Once at the cap, ignore further peers rather than evicting already-tracked ones.
    if (peerIdStr && pendingBlock.peerIdStrings.size < MAX_PEERS_PER_ROOT) {
      pendingBlock.peerIdStrings.add(peerIdStr);
    }

    this.prunePendingBlocks();
    return added;
  };

  private addByBlockInput = (blockInput: IBlockInput, peerIdStr?: string): void => {
    if (this.knownBadBlocks.has(blockInput.blockRootHex)) {
      this.logger.debug("Ignoring known bad block", {slot: blockInput.slot, root: blockInput.blockRootHex, peerIdStr});
      return;
    }

    let pendingBlock = this.pendingBlocks.get(blockInput.blockRootHex);
    // if entry is missing or was added via rootHex and now we have more complete information overwrite
    // the existing information with the more complete cache entry
    if (!pendingBlock || !isPendingBlockInput(pendingBlock)) {
      pendingBlock = {
        // can be added via unknown parent and we may already have full block input. need to check and set correctly
        // so we pull the data if its missing or handle the block correctly in getIncompleteAndAncestorBlocks
        status: blockInput.hasBlockAndAllData() ? PendingBlockInputStatus.downloaded : PendingBlockInputStatus.pending,
        blockInput,
        peerIdStrings: new Set(),
        timeAddedSec: Date.now() / 1000,
      };
      this.pendingBlocks.set(blockInput.blockRootHex, pendingBlock);

      this.logger.verbose("Added blockInput to BlockInputSync.pendingBlocks", {
        ...pendingBlock.blockInput.getLogMeta(),
        delaySec: this.chain.clock.secFromSlot(blockInput.slot),
      });
    }

    // bound peers tracked per root: propagationSource is recorded pre-validation, so cap the set (#9923).
    // Once at the cap, ignore further peers rather than evicting already-tracked ones.
    if (peerIdStr && pendingBlock.peerIdStrings.size < MAX_PEERS_PER_ROOT) {
      pendingBlock.peerIdStrings.add(peerIdStr);
    }

    this.prunePendingBlocks();
  };

  /**
   * Limit pending blocks to prevent DOS attacks that cause OOM. Any gossip message with an unknown root adds a root-only
   * entry before validation, so those nothing waits on are evicted before a block or a root a pending block waits on.
   * A downloaded block is only checked against its root and proposer signature, not that the proposer is due at its
   * slot, so this only applies while blocks and the roots they wait on fill at most half the cap, otherwise they could
   * pin it and evict every new root on insertion.
   */
  private prunePendingBlocks(): void {
    if (this.pendingBlocks.size <= this.maxPendingBlocks) {
      return;
    }

    const awaitedRoots = new Set<RootHex>();
    for (const pendingBlock of this.pendingBlocks.values()) {
      if (isPendingBlockInput(pendingBlock)) {
        awaitedRoots.add(pendingBlock.blockInput.parentRootHex);
      }
    }
    const isKept = (rootHex: RootHex, pendingBlock: BlockInputSyncCacheItem): boolean =>
      isPendingBlockInput(pendingBlock) || awaitedRoots.has(rootHex);
    let keptCount = 0;
    for (const [rootHex, pendingBlock] of this.pendingBlocks) {
      if (isKept(rootHex, pendingBlock)) {
        keptCount++;
      }
    }

    let prunedItemCount = 0;
    if (keptCount <= this.maxPendingBlocks / 2) {
      for (const [rootHex, pendingBlock] of this.pendingBlocks) {
        if (this.pendingBlocks.size <= this.maxPendingBlocks) {
          break;
        }
        if (!isKept(rootHex, pendingBlock)) {
          this.pendingBlocks.delete(rootHex);
          prunedItemCount++;
        }
      }
    }
    for (const [rootHex, pendingBlock] of this.pendingBlocks) {
      if (this.pendingBlocks.size <= this.maxPendingBlocks) {
        break;
      }
      this.pendingBlocks.delete(rootHex);
      prunedItemCount++;
      // The block input cache is only trimmed on import, a block whose parent never resolves would stay there
      if (
        isPendingBlockInput(pendingBlock) &&
        pendingBlock.status !== PendingBlockInputStatus.processing &&
        this.getMissingBlockDependency(pendingBlock.blockInput).kind === "parentBlock"
      ) {
        this.chain.seenBlockInputCache.remove(rootHex);
      }
    }

    this.metrics?.blockInputSync.removedBlocks.inc({reason: DroppedItemReason.capacity}, prunedItemCount);
    this.logger.verbose(`Pruned ${prunedItemCount} items from BlockInputSync.pendingBlocks`);
  }

  private addByPayloadRootHex = (rootHex: RootHex, peerIdStr?: PeerIdStr, slot?: Slot): boolean => {
    if (this.knownBadBlocks.has(rootHex)) {
      this.logger.debug("Ignoring payload for known bad block root", {
        slot: slot ?? "unknown",
        root: rootHex,
        peerIdStr,
      });
      return false;
    }

    let pendingPayload = this.pendingPayloads.get(rootHex);
    let added = false;
    if (!pendingPayload) {
      pendingPayload = {
        status: PendingPayloadInputStatus.pending,
        rootHex,
        slot,
        peerIdStrings: new Set(),
        timeAddedSec: Date.now() / 1000,
      };
      this.pendingPayloads.set(rootHex, pendingPayload);
      added = true;

      this.logger.verbose("Added new payload rootHex to BlockInputSync.pendingPayloads", {
        slot: slot ?? "unknown",
        delaySec: slot != null ? this.chain.clock.secFromSlot(slot) : "unknown",
        root: rootHex,
        peerIdStr: peerIdStr ?? "unknown peer",
      });
    } else if (
      // update a previously slot-less entry once a slot becomes available
      slot !== undefined &&
      !isPendingPayloadInput(pendingPayload) &&
      !isPendingPayloadEnvelope(pendingPayload) &&
      pendingPayload.slot === undefined
    ) {
      pendingPayload.slot = slot;
    }
    if (peerIdStr && pendingPayload.peerIdStrings.size < MAX_PEERS_PER_ROOT) {
      pendingPayload.peerIdStrings.add(peerIdStr);
    }

    const prunedItemCount = pruneSetToMax(this.pendingPayloads, this.maxPendingBlocks);
    if (prunedItemCount > 0) {
      this.metrics?.blockInputSync.removedPayloads.inc({reason: DroppedItemReason.capacity}, prunedItemCount);
      this.logger.verbose(`Pruned ${prunedItemCount} items from BlockInputSync.pendingPayloads`);
    }
    return added;
  };

  /**
   * Resolve the block slot for a payload root.
   */
  private resolvePayloadSlot(rootHex: RootHex): Slot | undefined {
    // a pending block of the same root
    const pendingBlock = this.pendingBlocks.get(rootHex);
    if (pendingBlock) {
      const pendingBlockSlot = getBlockInputSyncCacheItemSlot(pendingBlock);
      if (typeof pendingBlockSlot === "number") {
        return pendingBlockSlot;
      }
    }

    // the block is in fork choice
    const forkChoiceSlot = this.chain.forkChoice.getBlockHexDefaultStatus(rootHex)?.slot;
    if (forkChoiceSlot !== undefined) {
      return forkChoiceSlot;
    }

    // a seen payload envelope input
    return this.chain.seenPayloadEnvelopeInputCache.get(rootHex)?.slot;
  }

  private addByPayloadInput = (payloadInput: PayloadEnvelopeInput, peerIdStr?: PeerIdStr): boolean => {
    if (this.knownBadBlocks.has(payloadInput.blockRootHex)) {
      this.logger.debug("Ignoring payload input for known bad block root", {
        slot: payloadInput.slot,
        root: payloadInput.blockRootHex,
        peerIdStr,
      });
      return false;
    }

    let pendingPayload = this.pendingPayloads.get(payloadInput.blockRootHex);
    const isNewRoot = pendingPayload === undefined;
    // Envelope-only entries must go through reconciliation to validate their speculative envelope.
    if (
      !pendingPayload ||
      pendingPayload.status === PendingPayloadInputStatus.pending ||
      pendingPayload.status === PendingPayloadInputStatus.downloaded
    ) {
      pendingPayload = this.toPendingPayloadInput(payloadInput, pendingPayload);
      this.pendingPayloads.set(payloadInput.blockRootHex, pendingPayload);

      this.logger.verbose("Added payloadInput to BlockInputSync.pendingPayloads", {
        slot: payloadInput.slot,
        root: payloadInput.blockRootHex,
        delaySec: this.chain.clock.secFromSlot(payloadInput.slot),
      });
    }

    if (peerIdStr && pendingPayload.peerIdStrings.size < MAX_PEERS_PER_ROOT) {
      pendingPayload.peerIdStrings.add(peerIdStr);
    }

    const prunedItemCount = pruneSetToMax(this.pendingPayloads, this.maxPendingBlocks);
    if (prunedItemCount > 0) {
      this.metrics?.blockInputSync.removedPayloads.inc({reason: DroppedItemReason.capacity}, prunedItemCount);
      this.logger.verbose(`Pruned ${prunedItemCount} items from BlockInputSync.pendingPayloads`);
    }
    return isNewRoot;
  };

  private onPeerConnected = (data: NetworkEventData[NetworkEvent.peerConnected]): void => {
    try {
      const peerId = data.peer;
      const peerSyncMeta = this.network.getConnectedPeerSyncMeta(peerId);
      const peerStatusChanged = this.peerBalancer.onPeerConnected(data.peer, peerSyncMeta);
      if (peerStatusChanged) {
        for (const pendingBlock of this.pendingBlocks.values()) {
          if (!isPendingBlockInput(pendingBlock)) {
            pendingBlock.peersWithoutBlock?.delete(peerId);
            pendingBlock.retryAtMs = undefined;
          }
        }
      }
      this.triggerUnknownBlockSearch();
    } catch (e) {
      this.logger.debug("Error handling peerConnected event", {}, e as Error);
    }
  };

  private onPeerDisconnected = (data: NetworkEventData[NetworkEvent.peerDisconnected]): void => {
    const peerId = data.peer;
    this.peerBalancer.onPeerDisconnected(peerId);
    for (const pendingBlock of this.pendingBlocks.values()) {
      if (!isPendingBlockInput(pendingBlock)) {
        pendingBlock.peersWithoutBlock?.delete(peerId);
      }
    }
    this.scheduleRateLimitBackoffRetry();
  };

  /**
   * A peer can make us retain a signed block per validator key and slot until its parent resolves. Bound the bytes
   * retained per peer, its oldest blocks still waiting on their parent are removed first.
   */
  private limitRetainedBlocks(blockInput: IBlockInput, peerIdStr: PeerIdStr): void {
    const pendingBlock = this.pendingBlocks.get(blockInput.blockRootHex);
    if (pendingBlock === undefined || !isPendingBlockInput(pendingBlock) || pendingBlock.retainedBy !== undefined) {
      return;
    }
    pendingBlock.retainedBy = peerIdStr;
    pendingBlock.retainedBytes = this.config
      .getForkTypes(blockInput.slot)
      .SignedBeaconBlock.value_serializedSize(blockInput.getBlock());

    const retainedBlocks: PendingBlockInput[] = [];
    let retainedBytes = 0;
    for (const item of this.pendingBlocks.values()) {
      if (isPendingBlockInput(item) && item.retainedBy === peerIdStr && this.isWaitingOnParent(item)) {
        retainedBlocks.push(item);
        retainedBytes += item.retainedBytes ?? 0;
      }
    }
    // One block of the max gossip size fits, honest blocks are far smaller
    for (const item of retainedBlocks) {
      if (retainedBytes <= this.config.MAX_PAYLOAD_SIZE) {
        break;
      }
      retainedBytes -= item.retainedBytes ?? 0;
      this.removeUnresolvedBlock(item, DroppedItemReason.peerBudget);
    }
  }

  /**
   * Blocks are otherwise only pruned once finalization passes them, which never happens for a parent that does not resolve
   */
  private pruneUnresolvedBlocks = (): void => {
    const nowSec = Date.now() / 1000;
    const slotDurationMs = this.config.getSlotDurationMs(this.config.getForkName(this.chain.clock.currentSlot));
    const maxSecInCache = (PRUNE_UNRESOLVED_SLOT_EPOCHS * SLOTS_PER_EPOCH * slotDurationMs) / 1000;
    for (const pendingBlock of this.pendingBlocks.values()) {
      if (
        isPendingBlockInput(pendingBlock) &&
        nowSec - pendingBlock.timeAddedSec > maxSecInCache &&
        this.isWaitingOnParent(pendingBlock)
      ) {
        this.removeUnresolvedBlock(pendingBlock, DroppedItemReason.agedOut);
      }
    }
  };

  private isWaitingOnParent(pendingBlock: PendingBlockInput): boolean {
    if (pendingBlock.status === PendingBlockInputStatus.processing) {
      return false;
    }
    const {kind} = this.getMissingBlockDependency(pendingBlock.blockInput);
    return kind === "parentBlock" || kind === "parentPayload";
  }

  /**
   * Removes only the block itself, its descendants request it again by root and its claimed ancestors stay cached
   */
  private removeUnresolvedBlock(pendingBlock: PendingBlockInput, reason: DroppedItemReason): void {
    const rootHex = pendingBlock.blockInput.blockRootHex;
    this.pendingBlocks.delete(rootHex);
    this.chain.seenBlockInputCache.remove(rootHex);
    this.metrics?.blockInputSync.removedBlocks.inc({reason});
    this.logger.debug("Removed unresolved BlockInputSync block", {
      slot: pendingBlock.blockInput.slot,
      root: rootHex,
      reason,
    });
  }

  /**
   * Post-gloas, a locally complete block can still be blocked on its parent's execution payload lineage.
   * Distinguish which dependency is missing so the scheduler can enqueue the right follow-up work.
   */
  private getMissingBlockDependency(
    blockInput: IBlockInput
  ):
    | {kind: "ready"}
    | {kind: "block" | "parentBlock"; rootHex: RootHex}
    | {kind: "parentPayload"; rootHex: RootHex; slot: Slot}
    | {kind: "invalidParentPayload"; parentRootHex: RootHex; parentBlockHashHex: RootHex} {
    const parentRootHex = blockInput.parentRootHex;
    const parentBlock = this.chain.forkChoice.getBlockHexDefaultStatus(parentRootHex);
    if (!parentBlock) {
      return {kind: "parentBlock", rootHex: parentRootHex};
    }

    if (!blockInput.hasBlock()) {
      return {kind: "block", rootHex: blockInput.blockRootHex};
    }

    if (this.config.getForkSeq(blockInput.slot) < ForkSeq.gloas) {
      return {kind: "ready"};
    }

    const block = blockInput.getBlock() as gloas.SignedBeaconBlock;
    const parentBlockHashHex = toRootHex(block.message.body.signedExecutionPayloadBid.message.parentBlockHash);
    if (this.chain.forkChoice.getBlockHexAndBlockHash(parentRootHex, parentBlockHashHex) !== null) {
      return {kind: "ready"};
    }

    // The parent's payload is known but does not match `parentBlockHashHex`
    if (this.chain.forkChoice.hasPayloadHexUnsafe(parentRootHex)) {
      return {kind: "invalidParentPayload", parentRootHex, parentBlockHashHex};
    }

    // Parent is in fork choice but its payload `parentBlockHashHex` isn't revealed yet
    return {kind: "parentPayload", rootHex: parentRootHex, slot: parentBlock.slot};
  }

  private advancePendingBlock(pendingBlock: PendingBlockInput): AdvancePendingBlockResult {
    const missingDependency = this.getMissingBlockDependency(pendingBlock.blockInput);

    switch (missingDependency.kind) {
      case "ready":
        return "ready";

      case "block":
        pendingBlock.status = PendingBlockInputStatus.pending;
        return "queued_block";

      case "parentBlock": {
        let added = this.addByRootHex(missingDependency.rootHex);
        for (const peerIdStr of pendingBlock.peerIdStrings) {
          added = this.addByRootHex(missingDependency.rootHex, peerIdStr) || added;
        }
        return added ? "queued_parent_block" : "blocked";
      }

      case "parentPayload": {
        let added = this.addByPayloadRootHex(missingDependency.rootHex, undefined, missingDependency.slot);
        for (const peerIdStr of pendingBlock.peerIdStrings) {
          added = this.addByPayloadRootHex(missingDependency.rootHex, peerIdStr, missingDependency.slot) || added;
        }
        return added ? "queued_parent_payload" : "blocked";
      }

      case "invalidParentPayload":
        this.logger.debug("Removing block with conflicting parent payload hash", {
          slot: pendingBlock.blockInput.slot,
          root: pendingBlock.blockInput.blockRootHex,
          parentRoot: missingDependency.parentRootHex,
          parentBlockHash: missingDependency.parentBlockHashHex,
        });
        this.removeAndDownScoreAllDescendants(pendingBlock, DroppedItemReason.invalidParentPayload);
        return "removed";
    }
  }

  private toPendingPayloadInput(
    payloadInput: PayloadEnvelopeInput,
    previous?: PayloadSyncCacheItem,
    envelope?: gloas.SignedExecutionPayloadEnvelope
  ): PendingPayloadInput {
    // Normalize every payload queueing path into the same cache shape while preserving first-seen
    // timing and peer provenance from any earlier by-root or envelope-only entry.
    const queuedEnvelope = envelope ?? (previous && isPendingPayloadEnvelope(previous) ? previous.envelope : undefined);

    if (queuedEnvelope && !payloadInput.hasPayloadEnvelope()) {
      payloadInput.addPayloadEnvelope({
        envelope: queuedEnvelope,
        source: PayloadEnvelopeInputSource.byRoot,
        seenTimestampSec: Date.now() / 1000,
      });
    }

    return {
      status: payloadInput.isComplete() ? PendingPayloadInputStatus.downloaded : PendingPayloadInputStatus.pending,
      payloadInput,
      timeAddedSec: previous?.timeAddedSec ?? Date.now() / 1000,
      timeSyncedSec: payloadInput.isComplete() ? Date.now() / 1000 : undefined,
      peerIdStrings: new Set(previous?.peerIdStrings ?? []),
    };
  }

  /**
   * Gather tip parent blocks with unknown parent and do a search for all of them
   */
  private triggerUnknownBlockSearch = (): void => {
    // Cheap early stop to prevent calling the network.getConnectedPeers()
    if (!this.subscribedToNetworkEvents || (this.pendingBlocks.size === 0 && this.pendingPayloads.size === 0)) {
      return;
    }

    // If the node loses all peers with pending unknown blocks or payloads, the sync will stall
    const connectedPeers = this.network.getConnectedPeers();
    const hasConnectedPeers = connectedPeers.length > 0;

    // Gossip, getBlobs or column reconstruction can complete a pending block's data through the shared BlockInput.
    // With only half the columns the block stays pending, its fetch asks a peer for the rest before reconstructing
    for (const block of this.pendingBlocks.values()) {
      if (
        isPendingBlockInput(block) &&
        block.status === PendingBlockInputStatus.pending &&
        block.blockInput.hasBlockAndAllData() &&
        (!isBlockInputColumns(block.blockInput) || block.blockInput.hasComputedAllData())
      ) {
        block.status = PendingBlockInputStatus.downloaded;
      }
    }

    const {unknowns, ancestors} = getUnknownAndAncestorBlocks(this.pendingBlocks);
    let processedBlocks = 0;
    let shouldRerunBlockSearch = false;

    for (const block of ancestors) {
      const advanceResult = this.advancePendingBlock(block);
      switch (advanceResult) {
        case "ready":
          processedBlocks++;
          this.processReadyBlock(block).catch((e) => {
            this.logger.debug("Unexpected error - process old downloaded block", {}, e);
          });
          break;

        case "queued_block":
        case "queued_parent_block":
          shouldRerunBlockSearch = true;
          break;

        case "queued_parent_payload":
        case "blocked":
        case "removed":
          break;
      }
    }

    if (unknowns.length > 0) {
      if (!hasConnectedPeers) {
        this.logger.debug("No connected peers, skipping unknown block download.");
      } else {
        // Blocks and roots a pending block waits on are downloaded first, any gossip message with an unknown root adds
        // another root, and they all share the per-peer request budget
        const awaitedRoots = new Set<RootHex>();
        for (const pendingBlock of this.pendingBlocks.values()) {
          if (isPendingBlockInput(pendingBlock)) {
            awaitedRoots.add(pendingBlock.blockInput.parentRootHex);
          }
        }
        const isAwaited = (block: BlockInputSyncCacheItem): boolean =>
          isPendingBlockInput(block) || awaitedRoots.has(block.rootHex);

        // Most of the time there is exactly 1 unknown block
        for (const block of [...unknowns.filter(isAwaited), ...unknowns.filter((block) => !isAwaited(block))]) {
          this.downloadBlock(block).catch((e) => {
            this.logger.debug("Unexpected error - downloadBlock", {root: getBlockInputSyncCacheItemRootHex(block)}, e);
          });
        }
      }
    } else if (ancestors.length > 0) {
      // It's rare when there is no unknown block
      // see https://github.com/ChainSafe/lodestar/issues/5649#issuecomment-1594213550
      this.logger.verbose("No unknown block, process ancestor downloaded blocks", {
        pendingBlocks: this.pendingBlocks.size,
        ancestorBlocks: ancestors.length,
        processedBlocks,
      });
    }

    // Blocks can unblock payloads and payloads can unblock blocks, so every scheduler pass services both queues.
    for (const payload of Array.from(this.pendingPayloads.values())) {
      if (isPendingPayloadInput(payload) && payload.status === PendingPayloadInputStatus.downloaded) {
        this.processPayload(payload).catch((e) => {
          this.logger.debug("Unexpected error - process downloaded payload", {}, e);
        });
        continue;
      }

      if (isPendingPayloadEnvelope(payload)) {
        this.reconcilePayloadEnvelope(payload).catch((e) => {
          this.logger.debug("Unexpected error - reconcile pending payload envelope", {}, e);
        });
        continue;
      }

      if (!hasConnectedPeers) {
        this.logger.debug("No connected peers, skipping unknown payload download.", {
          root: getPayloadSyncCacheItemRootHex(payload),
        });
        continue;
      }

      this.downloadPayload(payload).catch((e) => {
        this.logger.debug("Unexpected error - downloadPayload", {root: getPayloadSyncCacheItemRootHex(payload)}, e);
      });
    }

    if (shouldRerunBlockSearch) {
      this.triggerUnknownBlockSearch();
    }
  };

  /**
   * Returns false if there is no backoff left to wait for, in which case no retry is scheduled.
   */
  private scheduleRateLimitBackoffRetry(): boolean {
    this.clearRateLimitBackoffTimer();

    if (!this.subscribedToNetworkEvents || (this.pendingBlocks.size === 0 && this.pendingPayloads.size === 0)) {
      return false;
    }

    const now = Date.now();
    const retryAt = this.peerBalancer.getNextRateLimitRetryAt();
    if (retryAt === null) {
      return false;
    }

    this.rateLimitBackoffTimeout = setTimeout(
      () => {
        this.rateLimitBackoffTimeout = undefined;
        this.triggerUnknownBlockSearch();
        this.scheduleRateLimitBackoffRetry();
      },
      Math.max(0, retryAt - now)
    );
    return true;
  }

  private clearRateLimitBackoffTimer(): void {
    if (this.rateLimitBackoffTimeout !== undefined) {
      clearTimeout(this.rateLimitBackoffTimeout);
      this.rateLimitBackoffTimeout = undefined;
    }
  }

  private scheduleDownloadRetry(retryAtMs: number): void {
    if (this.downloadRetryAtMs !== undefined && this.downloadRetryAtMs <= retryAtMs) {
      return;
    }

    this.clearDownloadRetryTimer();
    this.downloadRetryAtMs = retryAtMs;
    this.downloadRetryTimeout = setTimeout(
      () => {
        this.downloadRetryTimeout = undefined;
        this.downloadRetryAtMs = undefined;
        this.triggerUnknownBlockSearch();
      },
      Math.max(0, retryAtMs - Date.now())
    );
  }

  private clearDownloadRetryTimer(): void {
    if (this.downloadRetryTimeout !== undefined) {
      clearTimeout(this.downloadRetryTimeout);
      this.downloadRetryTimeout = undefined;
    }
    this.downloadRetryAtMs = undefined;
  }

  /**
   * Start this slot's payload poll: end the previous slot's loop, move roots it never got to
   * into pendingPayloads, then poll from PAYLOAD_DUE to the end of the slot.
   */
  private startPayloadPollAtSlot = (slot: Slot): void => {
    if (!isForkPostGloas(this.config.getForkName(slot))) {
      return;
    }
    // end the previous slot's loop, wherever it is: its sleep is bound to this same controller
    this.payloadPollAbortController?.abort();
    this.payloadPollAbortController = new AbortController();
    // entries from an earlier slot is not polled
    for (const [rootHex, {slot: deferredSlot, source, peer}] of this.deferredPayloadRoots) {
      if (deferredSlot < slot) {
        if (!this.chain.forkChoice.hasPayloadHexUnsafe(rootHex)) {
          this.addDeferredPayloadRoot(rootHex, deferredSlot, source, peer);
        }
        this.deferredPayloadRoots.delete(rootHex);
      }
    }
    this.pollPayloadsAtSlot(slot, this.payloadPollAbortController.signal).catch((e) => {
      if (!isErrorAborted(e)) {
        this.logger.debug("Error polling payloads", {slot}, e as Error);
      }
    });
  };

  /**
   * Poll unknown payloads of the current slot.
   */
  private async pollPayloadsAtSlot(slot: Slot, signal: AbortSignal): Promise<void> {
    const fork = this.config.getForkName(slot);
    // fixed tick count so the loop cannot outlive its slot: for mainnet, it's 6 ticks
    const tickCount = Math.floor(
      (this.config.getSlotDurationMs(fork) - this.config.getPayloadDueMs(fork)) / PAYLOAD_POLL_INTERVAL_MS
    );
    // a root still missing on several ticks is searched on each of them, recorded once
    const searchedRoots = new Set<RootHex>();
    let polls = 0;

    try {
      await sleep(Math.max(0, this.config.getPayloadDueMs(fork) - this.chain.clock.msFromSlot(slot)), signal);

      for (polls = 0; polls < tickCount; polls++) {
        // Every gossip trigger of an optimistic search can be dropped before its block is known, e.g. when peers
        // flood the slot with unknown roots, so the payload of the slot's head block is always watched.
        // The genesis block has no payload envelope
        const head = this.chain.forkChoice.getHead();
        if (head.slot === slot && slot !== GENESIS_SLOT && !this.deferredPayloadRoots.has(head.blockRoot)) {
          this.deferredPayloadRoots.set(head.blockRoot, {slot, source: BlockInputSource.gossip});
        }

        let importedCount = 0;
        for (const [rootHex, {slot: deferredSlot, source, peer}] of this.deferredPayloadRoots) {
          if (this.chain.forkChoice.hasPayloadHexUnsafe(rootHex)) {
            importedCount++;
            continue;
          }
          // copy to the regular pendingPayloads so that we can search
          this.addDeferredPayloadRoot(rootHex, deferredSlot, source, peer);
          searchedRoots.add(rootHex);
        }

        // an empty deferredPayloadRoots means there is no optimistic search comes before PAYLOAD_DUE
        // we have to poll until the payload of current slot is imported or slot end
        if (this.deferredPayloadRoots.size > 0 && importedCount === this.deferredPayloadRoots.size) {
          if (searchedRoots.size > 0) {
            // the backup search was needed
            this.metrics?.blockInputSync.deferredPayloadResult.inc({
              result: DeferredPayloadResult.ImportedAfterSearch,
            });
            this.metrics?.blockInputSync.deferredPayloadPolls.observe(polls);
            this.logger.verbose("Payload imported after unknown sync search", {
              slot,
              roots: Array.from(searchedRoots).join(","),
              polls,
            });
          } else {
            // this happens most of the time on devnet
            // gossip delivered everything before PAYLOAD_DUE
            this.metrics?.blockInputSync.deferredPayloadResult.inc({
              result: DeferredPayloadResult.ImportedBeforeSearch,
            });
          }
          return;
        }

        this.triggerUnknownBlockSearch();
        if (polls < tickCount - 1) {
          // no sleep after the last tick: the loop would otherwise end right at the slot boundary,
          // where startPayloadPollAtSlot aborts it
          await sleep(PAYLOAD_POLL_INTERVAL_MS, signal);
        }
      }

      // reaching here means the early return never fired
      if (this.deferredPayloadRoots.size > 0) {
        this.metrics?.blockInputSync.deferredPayloadResult.inc({result: DeferredPayloadResult.Unresolved});
        this.logger.debug("Deferred payloads still missing at end of slot", {
          slot,
          roots: Array.from(this.deferredPayloadRoots.keys()).join(","),
        });
      } else {
        // no optimistic search and no payload import ended the loop, eg a skipped slot
        this.metrics?.blockInputSync.deferredPayloadResult.inc({result: DeferredPayloadResult.ResolvedNoRoot});
        this.logger.debug("No deferred payloads at slot", {
          slot,
        });
      }
    } catch (e) {
      if (!isErrorAborted(e)) {
        throw e;
      }
      this.logger.verbose("Payload poll aborted", {slot, polls, msIntoSlot: this.chain.clock.msFromSlot(slot)});
    }
  }

  private addDeferredPayloadRoot(rootHex: RootHex, slot: Slot, source: BlockInputSource, peer?: PeerIdStr): void {
    const isNewRoot = this.addByPayloadRootHex(rootHex, peer, slot);
    if (isNewRoot) {
      this.metrics?.blockInputSync.requests.inc({type: PendingBlockType.DEFERRED_PAYLOAD_BLOCK_ROOT});
      this.metrics?.blockInputSync.payloadSource.inc({source});
    }
  }

  private async downloadBlock(block: BlockInputSyncCacheItem): Promise<void> {
    if (block.status !== PendingBlockInputStatus.pending) {
      return;
    }
    if (block.retryAtMs !== undefined && block.retryAtMs > Date.now()) {
      this.scheduleDownloadRetry(block.retryAtMs);
      return;
    }

    const rootHex = getBlockInputSyncCacheItemRootHex(block);
    const blockSlot = getBlockInputSyncCacheItemSlot(block);
    const logCtx = {
      slot: blockSlot,
      root: rootHex,
      pendingBlocks: this.pendingBlocks.size,
      ...(typeof blockSlot === "number" && {delaySec: this.chain.clock.secFromSlot(blockSlot)}),
    };

    this.logger.verbose("BlockInputSync.downloadBlock()", logCtx);

    block.status = PendingBlockInputStatus.fetching;

    const res = await wrapError(this.fetchBlockInput(block));

    if (!res.err) {
      this.metrics?.blockInputSync.downloadedBlocksSuccess.inc();
      const pending = res.result;
      // pruning may have deleted this entry while we were awaiting the network, do not resurrect it via the set below
      if (!this.pendingBlocks.has(rootHex)) {
        this.logger.verbose("Dropping downloaded block, entry pruned during fetch", logCtx);
        return;
      }
      this.pendingBlocks.set(rootHex, pending);
      const blockSlot = pending.blockInput.slot;
      const finalizedSlot = this.chain.forkChoice.getFinalizedBlock().slot;
      const delaySec = Date.now() / 1000 - computeTimeAtSlot(this.config, blockSlot, this.chain.genesisTime);
      this.metrics?.blockInputSync.elapsedTimeTillReceived.observe(delaySec);

      const parentInForkChoice = this.chain.forkChoice.hasBlockHex(pending.blockInput.parentRootHex);
      const logCtx2 = {
        ...logCtx,
        slot: blockSlot,
        delaySec,
        parentInForkChoice,
      };
      this.logger.verbose("Downloaded unknown block", logCtx2);

      if (parentInForkChoice) {
        // If the direct parent is already in fork choice, let the block state machine decide if
        // the next step is block import, parent payload download, or branch removal.
        const advanceResult = this.advancePendingBlock(pending);
        switch (advanceResult) {
          case "ready":
            this.processReadyBlock(pending).catch((e) => {
              this.logger.debug("Unexpected error - process newly downloaded block", logCtx2, e);
            });
            break;

          case "queued_block":
          case "queued_parent_block":
          case "queued_parent_payload":
            this.triggerUnknownBlockSearch();
            break;

          case "blocked":
          case "removed":
            break;
        }
      } else if (blockSlot <= finalizedSlot) {
        // the common ancestor of the downloading chain and canonical chain should be at least the finalized slot and
        // we should found it through forkchoice. If not, drop the chain without penalizing peers because pending entries are
        // block retained on failed download, so finalization can pass the block while it is still pending
        // 0 - 1 - ... - n - finalizedSlot
        //                \
        //                parent 1 - parent 2 - ... - unknownParent block
        this.logger.debug("Downloaded block is before finalized slot", {
          ...logCtx2,
          finalizedSlot,
        });
        this.removeAllDescendants(block, DroppedItemReason.belowFinalized);
      } else {
        this.onUnknownBlockRoot({rootHex: pending.blockInput.parentRootHex, source: BlockInputSource.byRoot});
      }
    } else {
      if (res.err instanceof UnknownBlockRateLimitedError) {
        const pendingBlock = this.pendingBlocks.get(rootHex);
        if (pendingBlock) {
          pendingBlock.status = PendingBlockInputStatus.pending;
          pendingBlock.retryAtMs = res.err.retryAt;
        }
        this.logger.debug("Deferring unknown block download due to peer rate limit", logCtx, res.err);
        if (!this.scheduleRateLimitBackoffRetry() || res.err.retryAt <= Date.now()) {
          // The backoff this download waited for expired in the meantime, a timer is only armed if another
          // peer is still in backoff and would retry it later than needed
          this.triggerUnknownBlockSearch();
        }
        return;
      }

      if (res.err instanceof DownloadByRootError) {
        switch (res.err.type.code) {
          case DownloadByRootErrorCode.BELOW_FINALIZED_SLOT:
            this.logger.debug("Downloaded block is before finalized slot", logCtx, res.err);
            this.removeAllDescendants(block, DroppedItemReason.belowFinalized);
            return;
          case DownloadByRootErrorCode.ATTESTER_SLASHINGS_DISABLED:
            this.logger.debug("Downloaded block contains attester slashings", logCtx, res.err);
            this.metrics?.blockInputSync.downloadedBlocksError.inc();
            this.removeAndBanAllDescendants(block, DroppedItemReason.invalidBlock);
            return;
        }
      }

      // The commitment count is part of the block root, unlike the signature, so no valid block has this root
      if (
        res.err instanceof DownloadByRootError &&
        res.err.type.code === DownloadByRootErrorCode.TOO_MANY_KZG_COMMITMENTS
      ) {
        this.logger.debug("Downloaded block exceeds the blob limit", logCtx, res.err);
        this.metrics?.blockInputSync.downloadedBlocksError.inc();
        this.removeAndBanAllDescendants(block, DroppedItemReason.invalidBlock);
        return;
      }

      this.metrics?.blockInputSync.downloadedBlocksError.inc();
      this.logger.debug("Failed to download unknown block root, retained for retry", logCtx, res.err);
      const pendingBlock = this.pendingBlocks.get(rootHex);
      // A partial download replaces the entry with a pending one that does not carry the failure count
      if (
        pendingBlock &&
        (pendingBlock.status === PendingBlockInputStatus.fetching ||
          pendingBlock.status === PendingBlockInputStatus.pending)
      ) {
        pendingBlock.status = PendingBlockInputStatus.pending;
        // Not retried on every search, any gossip message with an unknown root triggers one
        pendingBlock.failedDownloads = (block.failedDownloads ?? 0) + 1;
        const slotDurationMs = this.config.getSlotDurationMs(this.config.getForkName(this.chain.clock.currentSlot));
        pendingBlock.retryAtMs =
          Date.now() + Math.min(DOWNLOAD_RETRY_BASE_MS * 2 ** (pendingBlock.failedDownloads - 1), slotDurationMs);
        this.scheduleDownloadRetry(pendingBlock.retryAtMs);
      }
    }
  }

  /**
   * Import a block that has already passed the local dependency checks in BlockInputSync.
   * On error, remove and downscore descendants as appropriate for the failure type.
   */
  private async processReadyBlock(pendingBlock: PendingBlockInput): Promise<void> {
    if (pendingBlock.status !== PendingBlockInputStatus.downloaded) {
      return;
    }

    pendingBlock.status = PendingBlockInputStatus.processing;
    // this prevents unbundling attack
    // see https://lighthouse-blog.sigmaprime.io/mev-unbundling-rpc.html
    const {slot: blockSlot, proposerIndex} = pendingBlock.blockInput.getBlock().message;
    const blockRootHex = pendingBlock.blockInput.blockRootHex;
    const logCtx = {
      slot: blockSlot,
      root: blockRootHex,
      delaySec: this.chain.clock.secFromSlot(blockSlot),
    };
    this.logger.verbose("Processing downloaded block", logCtx);
    const fork = this.config.getForkName(blockSlot);
    const proposerBoostWindowMs = this.config.getAttestationDueMs(fork);
    if (
      this.chain.clock.msFromSlot(blockSlot) < proposerBoostWindowMs &&
      this.chain.seenBlockProposers.isKnown(blockSlot, proposerIndex)
    ) {
      // proposer is known by a gossip block already, wait a bit to make sure this block is not
      // eligible for proposer boost to prevent unbundling attack
      this.logger.verbose("Avoid proposer boost for this block of known proposer", {
        slot: blockSlot,
        root: blockRootHex,
        proposerIndex,
      });
      await sleep(proposerBoostWindowMs);
    }
    // At gossip time, it's critical to keep a good number of mesh peers.
    // To do that, the Gossip Job Wait Time should be consistently <3s to avoid the behavior penalties in gossip
    // Gossip Job Wait Time depends on the BLS Job Wait Time
    // so `blsVerifyOnMainThread = true`: we want to verify signatures immediately without affecting the bls thread pool.
    // otherwise we can't utilize bls thread pool capacity and Gossip Job Wait Time can't be kept low consistently.
    // See https://github.com/ChainSafe/lodestar/issues/3792
    const res = await wrapError(
      this.chain.processBlock(pendingBlock.blockInput, {
        ignoreIfKnown: true,
        // there could be finalized/head sync at the same time so we need to ignore if finalized
        // see https://github.com/ChainSafe/lodestar/issues/5650
        ignoreIfFinalized: true,
        blsVerifyOnMainThread: true,
      })
    );

    if (res.err) this.metrics?.blockInputSync.processedBlocksError.inc();
    else this.metrics?.blockInputSync.processedBlocksSuccess.inc();

    if (!res.err) {
      this.logger.verbose("Processed block from unknown sync", logCtx);
      // no need to update status to "processed", delete anyway
      this.pendingBlocks.delete(blockRootHex);

      if (isForkPostGloas(fork)) {
        const payloadInput = await this.chain.seenPayloadEnvelopeInputCache.getOrReload(blockRootHex);
        if (!payloadInput) {
          this.logger.debug("PayloadEnvelopeInput unavailable during unknown sync processReadyBlock()", logCtx);
        } else {
          // Similar to the gossip path: immediately attempt fetch of data columns from the execution engine.
          // The bid already carries the kzg commitments, so there is no reason to wait for the payload to arrive.
          this.chain.getBlobsTracker.triggerGetBlobs(payloadInput);
        }
      }

      // Re-enter the scheduler so descendants blocked on either parent blocks or parent payloads
      // are advanced through the same dependency checks as every other pending item.
      this.triggerUnknownBlockSearch();
    } else {
      const errorData = {slot: pendingBlock.blockInput.slot, root: blockRootHex};
      if (res.err instanceof BlockError) {
        switch (res.err.type.code) {
          // This cases are already handled with `{ignoreIfKnown: true}`
          // case BlockErrorCode.ALREADY_KNOWN:
          // case BlockErrorCode.GENESIS_BLOCK:

          case BlockErrorCode.PARENT_BLOCK_UNKNOWN:
          case BlockErrorCode.PRESTATE_MISSING:
            // Should not happen, mark as downloaded to try again latter
            this.logger.debug("Attempted to process block but its parent was still unknown", errorData, res.err);
            pendingBlock.status = PendingBlockInputStatus.downloaded;
            break;

          case BlockErrorCode.PARENT_PAYLOAD_UNKNOWN:
            this.logger.error(
              "processReadyBlock() hit unexpected parent payload dependency after readiness checks",
              {
                ...errorData,
                parentRoot: pendingBlock.blockInput.parentRootHex,
                parentBlockHash: res.err.type.parentBlockHash,
              },
              res.err
            );
            pendingBlock.status = PendingBlockInputStatus.downloaded;
            break;

          case BlockErrorCode.EXECUTION_ENGINE_ERROR:
            // Removing the block(s) without penalizing the peers, hoping for EL to
            // recover on a latter download + verify attempt.
            this.removeAllDescendants(pendingBlock, DroppedItemReason.elError, DroppedItemReason.elError);
            break;

          case BlockErrorCode.EXECUTION_ENGINE_INVALID:
            // Ban but do not downscore: optimistic-sync peers may forward and serve blocks whose payload is later
            // rejected by the execution engine. Per the spec, an INVALID execution payload SHOULD NOT cause a peer
            // to be down-scored or disconnected, only consensus-layer invalidity MAY.
            // https://github.com/ethereum/consensus-specs/blob/master/specs/bellatrix/p2p-interface.md#the-reqresp-domain
            this.logger.debug("Execution engine rejected block from unknown parent sync", errorData, res.err);
            this.removeAndBanAllDescendants(pendingBlock, DroppedItemReason.elInvalid);
            break;

          case BlockErrorCode.PER_BLOCK_PROCESSING_ERROR:
          case BlockErrorCode.INVALID_STATE_ROOT:
          case BlockErrorCode.INVALID_SIGNATURE:
          case BlockErrorCode.BLACKLISTED_BLOCK:
            this.logger.debug("Invalid block from unknown parent sync", errorData, res.err);
            // The root does not commit to the proposer signature, which is not verified yet if range sync cached the block.
            // Another copy of the block may then be valid.
            if (
              res.err.type.code === BlockErrorCode.INVALID_SIGNATURE &&
              !(await this.isValidProposerSignature(pendingBlock.blockInput.getBlock()))
            ) {
              this.removeAllDescendants(pendingBlock, DroppedItemReason.invalidBlock);
              break;
            }
            // Ban but do not downscore: peers may serve a block as soon as it passes gossip validation, before they run
            // the state transition, and others only referenced the root.
            // https://github.com/ethereum/consensus-specs/blob/v1.7.2/specs/deneb/p2p-interface.md#beaconblocksbyroot-v2
            this.removeAndBanAllDescendants(pendingBlock, DroppedItemReason.invalidBlock);
            break;

          default:
            // Block is not correct with respect to our chain. Log error loudly
            this.logger.debug("Error processing block from unknown parent sync", errorData, res.err);
            this.removeAllDescendants(pendingBlock, DroppedItemReason.invalidBlock);
        }
      }

      // Probably a queue error or something unwanted happened, mark as pending to try again latter
      else {
        this.logger.debug("Unknown error processing block from unknown block sync", errorData, res.err);
        pendingBlock.status = PendingBlockInputStatus.downloaded;
      }
    }
  }

  /** Returns false if the signature could not be verified */
  private async isValidProposerSignature(block: SignedBeaconBlock<ForkAll>): Promise<boolean> {
    const signatureSet = getBlockProposerSignatureSet(this.chain.config, block);
    const res = await wrapError(this.chain.bls.verifySignatureSets([signatureSet], {verifyOnMainThread: false}));
    return res.err === null && res.result;
  }

  /**
   * Reconcile an envelope-first payload entry once the block import path has seeded its
   * PayloadEnvelopeInput. This may queue block download, validate the speculative envelope, or
   * downgrade back to by-root fetching when the cached envelope does not match the imported block.
   */
  private async reconcilePayloadEnvelope(pendingPayload: PendingPayloadEnvelope): Promise<void> {
    const rootHex = getPayloadSyncCacheItemRootHex(pendingPayload);

    if (this.chain.forkChoice.hasPayloadHexUnsafe(rootHex)) {
      this.pendingPayloads.delete(rootHex);
      return;
    }

    if (!this.chain.forkChoice.hasBlockHex(rootHex)) {
      // Block not in fork choice yet. payloadInput may be seeded from the block body during download, so a
      // non-null payloadInput does not imply the block is imported; defer regardless and pull the block first.
      // onBlockImported re-triggers the search to resume this envelope.
      if (!this.pendingBlocks.has(rootHex)) {
        this.addByRootHex(rootHex);
      }

      const pendingBlock = this.pendingBlocks.get(rootHex);
      if (pendingBlock && this.network.getConnectedPeers().length > 0) {
        await this.downloadBlock(pendingBlock);
      }
      return;
    }

    const payloadInput = await this.chain.seenPayloadEnvelopeInputCache.getOrReload(rootHex);
    if (this.pendingPayloads.get(rootHex) !== pendingPayload) {
      return;
    }
    if (!payloadInput) {
      this.logger.debug("PayloadEnvelopeInput not yet reloadable for imported block, will retry", {
        root: rootHex,
      });
      return;
    }

    if (!payloadInput.hasPayloadEnvelope()) {
      const validationResult = await wrapError(
        validateGossipExecutionPayloadEnvelope(this.chain, pendingPayload.envelope)
      );
      if (this.pendingPayloads.get(rootHex) !== pendingPayload) {
        return;
      }
      if (validationResult.err) {
        const err = validationResult.err;
        const {envelopePeerId} = pendingPayload;
        // Same penalties as for an envelope validated right after download in fetchPayloadInput
        if (
          envelopePeerId !== undefined &&
          err instanceof ExecutionPayloadEnvelopeError &&
          (pendingPayload.envelope.message.payload.slotNumber !== payloadInput.slot ||
            toRootHex(pendingPayload.envelope.message.payload.blockHash) !== payloadInput.getBlockHashHex())
        ) {
          this.network.reportPeer(envelopePeerId, PeerAction.LowToleranceError, err.type.code);
        }

        this.logger.debug(
          "Pending payload envelope failed validation after block import, refetching by root",
          {slot: pendingPayload.envelope.message.payload.slotNumber, root: rootHex},
          err
        );

        const pendingPayloadByRoot: PendingPayloadRootHex = {
          status: PendingPayloadInputStatus.pending,
          rootHex,
          slot: payloadInput.slot,
          timeAddedSec: pendingPayload.timeAddedSec,
          peerIdStrings: new Set(pendingPayload.peerIdStrings),
        };
        // Do not prefer the peer whose envelope just failed validation
        if (envelopePeerId !== undefined) {
          pendingPayloadByRoot.peerIdStrings.delete(envelopePeerId);
        }
        this.pendingPayloads.set(rootHex, pendingPayloadByRoot);

        if (this.network.getConnectedPeers().length > 0) {
          await this.downloadPayload(pendingPayloadByRoot);
        }
        return;
      }
    }

    const upgradedPayload = this.toPendingPayloadInput(payloadInput, pendingPayload, pendingPayload.envelope);
    this.pendingPayloads.set(rootHex, upgradedPayload);

    if (upgradedPayload.status === PendingPayloadInputStatus.downloaded) {
      await this.processPayload(upgradedPayload);
      return;
    }

    await this.downloadPayload(upgradedPayload);
  }

  private async downloadPayload(payload: PayloadSyncCacheItem): Promise<void> {
    if (isPendingPayloadEnvelope(payload)) {
      await this.reconcilePayloadEnvelope(payload);
      return;
    }

    const rootHex = getPayloadSyncCacheItemRootHex(payload);
    if (this.chain.forkChoice.hasPayloadHexUnsafe(rootHex)) {
      this.pendingPayloads.delete(rootHex);
      return;
    }

    if (payload.status !== PendingPayloadInputStatus.pending) {
      return;
    }

    if (!isPendingPayloadInput(payload) && payload.slot === undefined) {
      payload.slot = this.resolvePayloadSlot(rootHex);
    }

    const payloadSlot = getPayloadSyncCacheItemSlot(payload);
    const logCtx = {
      slot: payloadSlot,
      root: rootHex,
      pendingPayloads: this.pendingPayloads.size,
      ...(typeof payloadSlot === "number" && {delaySec: this.chain.clock.secFromSlot(payloadSlot)}),
    };

    this.logger.verbose("BlockInputSync.downloadPayload()", logCtx);

    payload.status = PendingPayloadInputStatus.fetching;

    const res = await wrapError(this.fetchPayloadInput(payload));
    if (this.pendingPayloads.get(rootHex) !== payload) {
      this.logger.verbose("Dropping downloaded payload, entry changed during fetch", logCtx);
      return;
    }
    if (!res.err) {
      const pendingPayload = res.result;
      const resultRootHex = getPayloadSyncCacheItemRootHex(pendingPayload);
      this.pendingPayloads.set(resultRootHex, pendingPayload);
      const result = isPendingPayloadEnvelope(pendingPayload)
        ? DownloadResult.WaitingForBlock
        : this.chain.forkChoice.hasPayloadHexUnsafe(resultRootHex)
          ? DownloadResult.Late
          : DownloadResult.Resolved;
      this.metrics?.blockInputSync.downloadedPayloadsResult.inc({result});

      if (isPendingPayloadEnvelope(pendingPayload)) {
        await this.reconcilePayloadEnvelope(pendingPayload);
      } else if (pendingPayload.status === PendingPayloadInputStatus.downloaded) {
        this.metrics?.blockInputSync.elapsedTimeTillPayloadReceived.observe(
          Date.now() / 1000 - computeTimeAtSlot(this.config, pendingPayload.payloadInput.slot, this.chain.genesisTime)
        );
        await this.processPayload(pendingPayload);
      }
      return;
    }

    this.metrics?.blockInputSync.downloadedPayloadsResult.inc({result: DownloadResult.Failed});
    // Once the next proposer has built on the block or on its EMPTY variant, a payload no peer can serve was most
    // likely never revealed. A block that builds on it adds the root again
    if (
      typeof payloadSlot === "number" &&
      this.chain.clock.currentSlot > payloadSlot + 1 &&
      !(isPendingPayloadInput(payload) && payload.payloadInput.hasPayloadEnvelope()) &&
      !(res.err instanceof UnknownBlockRateLimitedError)
    ) {
      this.pendingPayloads.delete(rootHex);
      this.metrics?.blockInputSync.removedPayloads.inc({reason: DroppedItemReason.notRevealed}, 1);
      this.logger.debug("Failed to download unknown payload root, dropped", logCtx, res.err);
      return;
    }
    this.logger.debug("Failed to download unknown payload root, retained for retry", logCtx, res.err);
    if (!isPendingPayloadEnvelope(payload)) {
      payload.status = PendingPayloadInputStatus.pending;
    }
    if (
      res.err instanceof UnknownBlockRateLimitedError &&
      (!this.scheduleRateLimitBackoffRetry() || res.err.retryAt <= Date.now())
    ) {
      // The backoff this download waited for expired in the meantime, a timer is only armed if another
      // peer is still in backoff and would retry it later than needed
      this.triggerUnknownBlockSearch();
    }
  }

  private async processPayload(pendingPayload: PendingPayloadInput): Promise<void> {
    const rootHex = pendingPayload.payloadInput.blockRootHex;
    const logCtx = {
      slot: pendingPayload.payloadInput.slot,
      root: rootHex,
      delaySec: this.chain.clock.secFromSlot(pendingPayload.payloadInput.slot),
    };

    if (pendingPayload.status !== PendingPayloadInputStatus.downloaded) {
      this.logger.debug("Skipping payload processing before payload input is downloaded", {
        ...logCtx,
        status: pendingPayload.status,
      });
      return;
    }

    if (this.chain.forkChoice.hasPayloadHexUnsafe(rootHex)) {
      this.logger.debug("Payload already imported while processing unknown payload", logCtx);
      this.pendingPayloads.delete(rootHex);
      return;
    }

    if (!this.chain.forkChoice.hasBlockHex(rootHex)) {
      this.logger.debug("Payload input is ready before its block is in fork choice", logCtx);
      const added = this.addByRootHex(rootHex);
      pendingPayload.status = PendingPayloadInputStatus.downloaded;
      if (added) {
        this.triggerUnknownBlockSearch();
      }
      return;
    }

    pendingPayload.status = PendingPayloadInputStatus.processing;
    this.logger.debug("Processing downloaded payload", logCtx);

    const res = await wrapError(this.chain.processExecutionPayload(pendingPayload.payloadInput));
    // The executionPayload event emitted during import usually removes the entry before this point
    if (!res.err) {
      this.logger.debug("Processed payload from unknown sync", logCtx);
      this.pendingPayloads.delete(rootHex);
      this.triggerUnknownBlockSearch();
      return;
    }
    if (this.pendingPayloads.get(rootHex) !== pendingPayload) {
      return;
    }

    if (res.err instanceof PayloadError) {
      switch (res.err.type.code) {
        case PayloadErrorCode.BLOCK_NOT_IN_FORK_CHOICE:
          // Payload sync discovered the block dependency before the block queue did. Re-enqueue the
          // block and keep the payload ready so the scheduler can retry once the block reaches fork choice.
          if (this.addByRootHex(rootHex)) {
            this.triggerUnknownBlockSearch();
          }
          // Keep the payload out of any synchronous requeue pass; a later scheduler pass will retry it.
          pendingPayload.status = PendingPayloadInputStatus.downloaded;
          break;

        case PayloadErrorCode.EXECUTION_ENGINE_ERROR:
          this.logger.debug("Execution engine error while processing payload from unknown sync", logCtx, res.err);
          pendingPayload.status = PendingPayloadInputStatus.downloaded;
          break;

        // The invalid envelope is evicted from the seen cache in the cases below, otherwise the next
        // attempt would reuse it instead of fetching another envelope from peers
        case PayloadErrorCode.EXECUTION_ENGINE_INVALID:
          this.logger.debug("Error processing payload from unknown sync", logCtx, res.err);
          this.chain.seenPayloadEnvelopeInputCache.removeInvalid(pendingPayload.payloadInput);
          this.removePendingPayloadAndDescendants(rootHex, DroppedItemReason.elInvalid);
          break;

        case PayloadErrorCode.ENVELOPE_VERIFICATION_ERROR:
          this.logger.debug("Error processing payload from unknown sync", logCtx, res.err);
          this.chain.seenPayloadEnvelopeInputCache.removeInvalid(pendingPayload.payloadInput);
          this.removePendingPayloadAndDescendants(rootHex, DroppedItemReason.invalidEnvelope);
          break;

        case PayloadErrorCode.INVALID_SIGNATURE:
          this.logger.debug("Error processing payload from unknown sync", logCtx, res.err);
          this.chain.seenPayloadEnvelopeInputCache.removeInvalid(pendingPayload.payloadInput);
          this.removePendingPayloadAndDescendants(rootHex, DroppedItemReason.invalidSignature);
          break;

        default:
          this.logger.debug("Error processing payload from unknown sync", logCtx, res.err);
          if (this.pendingPayloads.delete(rootHex)) {
            this.metrics?.blockInputSync.removedPayloads.inc({reason: DroppedItemReason.unknown}, 1);
          }
      }
      return;
    }

    this.logger.debug("Unknown error processing payload from unknown sync", logCtx, res.err);
    pendingPayload.status = PendingPayloadInputStatus.downloaded;
  }

  /**
   * Download payload material keyed by beacon block root. Unlike block download, payload sync may
   * already have a locally cached envelope or partial columns, so each attempt starts from local state
   * and only asks peers for the remaining pieces.
   */
  private async fetchPayloadInput(
    cacheItem: PendingPayloadInput | PendingPayloadRootHex
  ): Promise<PendingPayloadInput | PendingPayloadEnvelope> {
    const rootHex = getPayloadSyncCacheItemRootHex(cacheItem);
    const blockRoot = fromHex(rootHex);
    const excludedPeers = new Set<PeerIdStr>();

    let slot = getPayloadSyncCacheItemSlot(cacheItem);
    let payloadInput = isPendingPayloadInput(cacheItem)
      ? cacheItem.payloadInput
      : await this.chain.seenPayloadEnvelopeInputCache.getOrReload(rootHex);
    let envelope = payloadInput?.hasPayloadEnvelope() ? payloadInput.getPayloadEnvelope() : undefined;
    // An envelope downloaded in an earlier attempt is validated with the peer of a later one
    let envelopePeerId: PeerIdStr | undefined;

    const fetchStartSec = Date.now() / 1000;
    if (typeof slot === "number") {
      this.metrics?.blockInputSync.payloadFetchBegin.observe(this.chain.clock.secFromSlot(slot, fetchStartSec));
    }

    let i = 0;
    let deferredByRateLimit = false;
    while (i++ < this.getMaxDownloadAttempts()) {
      const pendingColumns = payloadInput?.hasAllData()
        ? new Set<number>()
        : new Set(payloadInput?.getMissingSampledColumnMeta().missing ?? []);
      // Same `now` for both calls, a backoff expiring in between would be reported as no peer available
      const now = Date.now();
      // prefer peers that gossiped this payload root to us (#9923)
      const peerMeta = this.peerBalancer.bestPeerForPendingColumns(
        pendingColumns,
        excludedPeers,
        cacheItem.peerIdStrings,
        now,
        !isPendingPayloadInput(cacheItem)
      );
      if (peerMeta === null) {
        const retryAt = this.peerBalancer.getNextRateLimitRetryAt(pendingColumns, excludedPeers, now);
        if (retryAt !== null) {
          throw new UnknownBlockRateLimitedError(
            `Error fetching payload by root slot=${slot} root=${rootHex} after ${i}: peers with needed columns are rate-limited`,
            retryAt
          );
        }

        const reason =
          pendingColumns.size > 0
            ? `cannot find peer with needed columns=${prettyPrintIndices(Array.from(pendingColumns))}`
            : "no peer available to download pending payload";
        this.metrics?.blockInputSync.payloadFetchTime.observe(
          {result: FetchResult.FailureTriedAllPeers},
          Date.now() / 1000 - fetchStartSec
        );
        this.metrics?.blockInputSync.payloadFetchPeers.set({result: FetchResult.FailureTriedAllPeers}, i);
        throw Error(`Error fetching payload by root slot=${slot} root=${rootHex} after ${i}: ${reason}`);
      }

      const {peerId, client: peerClient} = peerMeta;

      try {
        if (!envelope) {
          envelope = await this.fetchExecutionPayloadEnvelope(peerId, blockRoot, rootHex);
          envelopePeerId = peerId;
          cacheItem.peerIdStrings.add(peerId);
          const slotWasUnknown = typeof slot !== "number";
          slot = envelope.message.payload.slotNumber;
          if (slotWasUnknown) {
            // we were not able to observe the time into slot when starting the fetch, do it now
            this.metrics?.blockInputSync.payloadFetchBegin.observe(this.chain.clock.secFromSlot(slot, fetchStartSec));
          }
        }

        payloadInput ??= await this.chain.seenPayloadEnvelopeInputCache.getOrReload(rootHex);
        if (!this.chain.forkChoice.hasBlockHex(rootHex)) {
          // Block not in fork choice yet. Validating now would throw BLOCK_ROOT_UNKNOWN, so keep the downloaded
          // envelope and wait for the block body; reconcilePayloadEnvelope validates once the block lands.
          // payloadInput may be seeded from the block body during download, so a non-null payloadInput does not
          // imply the block is imported.
          this.metrics?.blockInputSync.payloadFetchTime.observe(
            {result: FetchResult.SuccessWaitingForBlock},
            Date.now() / 1000 - fetchStartSec
          );
          this.metrics?.blockInputSync.payloadFetchPeers.set({result: FetchResult.SuccessWaitingForBlock}, i);
          return {
            status: PendingPayloadInputStatus.waitingForBlock,
            envelope,
            envelopePeerId,
            timeAddedSec: cacheItem.timeAddedSec,
            peerIdStrings: cacheItem.peerIdStrings,
          };
        }

        if (!payloadInput) {
          // Block is in fork choice but no PayloadEnvelopeInput exists, should have been created during block import.
          throw new Error(`Missing PayloadEnvelopeInput for known block ${rootHex}`);
        }

        if (!payloadInput.hasPayloadEnvelope()) {
          await validateGossipExecutionPayloadEnvelope(this.chain, envelope);
        }

        let pendingPayload = this.toPendingPayloadInput(payloadInput, cacheItem, envelope);
        if (!pendingPayload.payloadInput.hasAllData()) {
          const missing = pendingPayload.payloadInput.getMissingSampledColumnMeta().missing;
          if (missing.length > 0) {
            const columnSidecars = await this.fetchPayloadColumns(peerMeta, pendingPayload.payloadInput, missing);
            // toPendingPayloadInput copied cacheItem's set, so add to the object that is carried forward
            pendingPayload.peerIdStrings.add(peerId);
            const seenTimestampSec = Date.now() / 1000;
            for (const columnSidecar of columnSidecars) {
              if (pendingPayload.payloadInput.hasColumn(columnSidecar.index)) {
                continue;
              }

              pendingPayload.payloadInput.addColumn({
                columnSidecar,
                source: PayloadEnvelopeInputSource.byRoot,
                seenTimestampSec,
                peerIdStr: peerId,
              });
            }
            pendingPayload = this.toPendingPayloadInput(pendingPayload.payloadInput, pendingPayload);
          }
        }

        this.logger.verbose("BlockInputSync.fetchPayloadInput: successful download", {
          slot,
          rootHex,
          peerId,
          peerClient,
          ...(typeof slot === "number" && {delaySec: this.chain.clock.secFromSlot(slot)}),
          hasPayload: pendingPayload.payloadInput.hasPayloadEnvelope(),
          hasAllData: pendingPayload.payloadInput.hasAllData(),
        });

        if (pendingPayload.status === PendingPayloadInputStatus.downloaded) {
          // late = the payload got imported (via gossip) while we were downloading, same as the block path
          const result = this.chain.forkChoice.hasPayloadHexUnsafe(rootHex)
            ? FetchResult.SuccessLate
            : FetchResult.SuccessResolved;
          this.metrics?.blockInputSync.payloadFetchTime.observe({result}, Date.now() / 1000 - fetchStartSec);
          this.metrics?.blockInputSync.payloadFetchPeers.set({result}, i);
          return pendingPayload;
        }

        cacheItem = pendingPayload;
        payloadInput = pendingPayload.payloadInput;
      } catch (e) {
        this.logger.debug(
          "Error downloading payload in BlockInputSync.fetchPayloadInput",
          {slot, rootHex, attempt: i, peer: peerId, peerClient},
          e as Error
        );

        const rateLimitedUntilMs = getRateLimitedUntilMs(e);
        if (rateLimitedUntilMs !== null) {
          deferredByRateLimit = true;
          this.peerBalancer.onRateLimited(peerId, rateLimitedUntilMs);
          this.scheduleRateLimitBackoffRetry();
        } else if (e instanceof RequestError) {
          switch (e.type.code) {
            case RequestErrorCode.REQUEST_RATE_LIMITED:
            case RequestErrorCode.REQUEST_TIMEOUT:
              break;
            default:
              excludedPeers.add(peerId);
              break;
          }
        } else {
          excludedPeers.add(peerId);
        }

        // Honest peers serve the requested root and columns, and every path that stores payload columns verifies them
        if (e instanceof DownloadByRootError || e instanceof DataColumnSidecarValidationError) {
          this.network.reportPeer(peerId, PeerAction.LowToleranceError, e.type.code);
        }

        if (e instanceof ExecutionPayloadEnvelopeError) {
          // Range sync stores an envelope after checking only its root, slot and block hash, so an honest peer may
          // serve one that fails the other checks. Compared directly since validation stops at the first failure.
          if (
            envelope !== undefined &&
            payloadInput &&
            (envelope.message.payload.slotNumber !== payloadInput.slot ||
              toRootHex(envelope.message.payload.blockHash) !== payloadInput.getBlockHashHex())
          ) {
            if (envelopePeerId !== undefined) {
              this.network.reportPeer(envelopePeerId, PeerAction.LowToleranceError, e.type.code);
            }
            envelope = payloadInput.hasPayloadEnvelope() ? payloadInput.getPayloadEnvelope() : undefined;
          } else {
            switch (e.type.code) {
              // Caused by local state, the downloaded envelope may still be valid
              case ExecutionPayloadEnvelopeErrorCode.BLOCK_ROOT_UNKNOWN:
              case ExecutionPayloadEnvelopeErrorCode.ENVELOPE_ALREADY_KNOWN:
              case ExecutionPayloadEnvelopeErrorCode.PAYLOAD_ENVELOPE_INPUT_MISSING:
              case ExecutionPayloadEnvelopeErrorCode.UNKNOWN_BLOCK_STATE:
              // Every copy fails once the block is finalized
              case ExecutionPayloadEnvelopeErrorCode.BELONG_TO_FINALIZED_BLOCK:
                break;
              // The served copy is invalid, take the envelope from payloadInput or another peer on the next attempt
              default:
                envelope = payloadInput?.hasPayloadEnvelope() ? payloadInput.getPayloadEnvelope() : undefined;
                break;
            }
          }
        }
      } finally {
        this.peerBalancer.onRequestCompleted(peerId);
      }
    }

    this.metrics?.blockInputSync.payloadFetchTime.observe(
      {result: FetchResult.FailureMaxAttempts},
      Date.now() / 1000 - fetchStartSec
    );
    this.metrics?.blockInputSync.payloadFetchPeers.set({result: FetchResult.FailureMaxAttempts}, i - 1);

    const retryAt = deferredByRateLimit ? this.peerBalancer.getNextRateLimitRetryAt() : null;
    if (retryAt !== null) {
      throw new UnknownBlockRateLimitedError(
        `Error fetching payload with slot=${slot} root=${rootHex} after ${i - 1} attempts: peers are rate-limited`,
        retryAt
      );
    }
    throw Error(`Error fetching payload with slot=${slot} root=${rootHex} after ${i - 1} attempts.`);
  }

  private async fetchExecutionPayloadEnvelope(
    peerIdStr: PeerIdStr,
    blockRoot: Uint8Array,
    rootHex: RootHex
  ): Promise<gloas.SignedExecutionPayloadEnvelope> {
    const response = await this.network.sendExecutionPayloadEnvelopesByRoot(peerIdStr, [blockRoot]);
    const envelope = response.at(0);
    if (!envelope) {
      throw new Error(`Missing execution payload envelope for root=${rootHex}`);
    }

    const receivedRootHex = toRootHex(envelope.message.beaconBlockRoot);
    if (receivedRootHex !== rootHex) {
      throw new DownloadByRootError({
        code: DownloadByRootErrorCode.MISMATCH_BLOCK_ROOT,
        peer: prettyPrintPeerIdStr(peerIdStr),
        requestedBlockRoot: rootHex,
        receivedBlockRoot: receivedRootHex,
      });
    }

    return envelope;
  }

  private async fetchPayloadColumns(
    peerMeta: PeerSyncMeta,
    payloadInput: PayloadEnvelopeInput,
    missing: number[]
  ): Promise<gloas.DataColumnSidecar[]> {
    const {peerId: peerIdStr} = peerMeta;
    const peerColumns = new Set(peerMeta.custodyColumns ?? []);
    const requestedColumns = missing.filter((columnIndex) => peerColumns.has(columnIndex));
    if (requestedColumns.length === 0) {
      return [];
    }

    const columnSidecars = (await this.network.sendDataColumnSidecarsByRoot(peerIdStr, [
      {blockRoot: fromHex(payloadInput.blockRootHex), columns: requestedColumns},
    ])) as gloas.DataColumnSidecar[];

    if (columnSidecars.length === 0) {
      throw new Error(`No data column sidecars returned for payload root=${payloadInput.blockRootHex}`);
    }

    const requestedColumnsSet = new Set(requestedColumns);
    const extraColumns = columnSidecars.filter((columnSidecar) => !requestedColumnsSet.has(columnSidecar.index));
    if (extraColumns.length > 0) {
      throw new DownloadByRootError({
        code: DownloadByRootErrorCode.EXTRA_SIDECAR_RECEIVED,
        peer: prettyPrintPeerIdStr(peerIdStr),
        slot: payloadInput.slot,
        blockRoot: payloadInput.blockRootHex,
        invalidIndices: prettyPrintIndices(extraColumns.map((column) => column.index)),
      });
    }

    // PayloadEnvelopeInput already carries the block slot, root, and commitments, so reuse the
    // block-based Gloas validator rather than maintaining a second payload-specific variant.
    await validateGloasBlockDataColumnSidecars(
      payloadInput.slot,
      fromHex(payloadInput.blockRootHex),
      payloadInput.getBlobKzgCommitments(),
      columnSidecars,
      this.chain.metrics?.peerDas
    );
    return columnSidecars;
  }

  /**
   * From a set of shuffled peers:
   *   - fetch the block
   *   - from deneb, fetch all missing blobs
   *   - from peerDAS, fetch sampled columns
   * TODO: this means we only have block root, and nothing else. Consider to reflect this in the function name
   * prefulu, will attempt a max of `MAX_ATTEMPTS_PER_BLOCK` on different peers, postfulu we may attempt more as defined in `getMaxDownloadAttempts()` function
   * Also verifies the received block root + returns the peer that provided the block for future downscoring.
   */
  private async fetchBlockInput(cacheItem: BlockInputSyncCacheItem): Promise<PendingBlockInput> {
    const rootHex = getBlockInputSyncCacheItemRootHex(cacheItem);
    const excludedPeers = isPendingBlockInput(cacheItem)
      ? new Set<PeerIdStr>()
      : new Set<PeerIdStr>(cacheItem.peersWithoutBlock ?? []);
    const defaultPendingColumns = new Set(this.network.custodyConfig.sampledColumns);

    const fetchStartSec = Date.now() / 1000;
    let slot = isPendingBlockInput(cacheItem) ? cacheItem.blockInput.slot : undefined;
    if (slot !== undefined) {
      this.metrics?.blockInputSync.fetchBegin.observe(this.chain.clock.secFromSlot(slot, fetchStartSec));
    }

    let i = 0;
    let deferredByRateLimit = false;
    let requestedWhenReconstructable = false;
    while (i++ < this.getMaxDownloadAttempts()) {
      const reconstructable =
        isPendingBlockInput(cacheItem) &&
        isBlockInputColumns(cacheItem.blockInput) &&
        cacheItem.blockInput.hasBlockAndAllData();
      // Reconstruction recovers whole rows however many columns are missing, so only one more request is worth it,
      // further peers could each hold the import until their response times out
      if (reconstructable) {
        if (requestedWhenReconstructable) {
          break;
        }
        requestedWhenReconstructable = true;
      }
      const pendingColumns =
        isPendingBlockInput(cacheItem) && isBlockInputColumns(cacheItem.blockInput)
          ? new Set(cacheItem.blockInput.getMissingSampledColumnMeta().missing)
          : defaultPendingColumns;
      // Same `now` for both calls, a backoff expiring in between would be reported as no peer available
      const now = Date.now();
      // prefer peers that gossiped this block root to us (#9923)
      const peerMeta = this.peerBalancer.bestPeerForPendingColumns(
        pendingColumns,
        excludedPeers,
        cacheItem.peerIdStrings,
        now,
        !isPendingBlockInput(cacheItem)
      );
      if (peerMeta === null) {
        if (reconstructable) {
          break;
        }

        const retryAt = this.peerBalancer.getNextRateLimitRetryAt(pendingColumns, excludedPeers, now);
        if (retryAt !== null) {
          throw new UnknownBlockRateLimitedError(
            `Error fetching UnknownBlockRoot slot=${slot} root=${rootHex} after ${i}: peers with needed columns are rate-limited`,
            retryAt
          );
        }

        // no more peer with needed columns to try, throw error
        const message = `Error fetching UnknownBlockRoot slot=${slot} root=${rootHex} after ${i}: cannot find peer with needed columns=${prettyPrintIndices(Array.from(pendingColumns))}`;
        this.metrics?.blockInputSync.fetchTime.observe(
          {result: FetchResult.FailureTriedAllPeers},
          Date.now() / 1000 - fetchStartSec
        );
        this.metrics?.blockInputSync.fetchPeers.set({result: FetchResult.FailureTriedAllPeers}, i);
        throw Error(message);
      }
      const {peerId, client: peerClient} = peerMeta;

      try {
        const downloadResult = await downloadByRoot({
          config: this.config,
          network: this.network,
          chain: this.chain,
          emitter: this.chain.emitter,
          peerMeta,
          cacheItem,
        });
        cacheItem = downloadResult.result;
        cacheItem.peerIdStrings.add(peerId);
        if (slot === undefined) {
          slot = cacheItem.blockInput.slot;
          // we were not able to observe the time into slot when starting the fetch, do it now
          this.metrics?.blockInputSync.fetchBegin.observe(this.chain.clock.secFromSlot(slot, fetchStartSec));
        }

        const logCtx = {slot, rootHex, peerId, peerClient, delaySec: this.chain.clock.secFromSlot(slot)};
        this.logger.verbose("BlockInputSync.fetchBlockInput: successful download", logCtx);
        this.metrics?.blockInputSync.downloadByRoot.success.inc();
        const warnings = downloadResult.warnings;
        if (warnings) {
          for (const warning of warnings) {
            this.logger.debug("BlockInputSync.fetchBlockInput: downloaded with warning", logCtx, warning);
            this.metrics?.blockInputSync.downloadByRoot.warn.inc({code: warning.type.code, client: peerClient});
            // A partial response is legal, columns that were not requested are not
            if (warning.type.code === DownloadByRootErrorCode.EXTRA_SIDECAR_RECEIVED) {
              this.network.reportPeer(peerId, PeerAction.LowToleranceError, warning.type.code);
              excludedPeers.add(peerId);
            }
            // Not picked again for this block, it would be preferred as a previous source of it
            if (warning.type.code === DownloadByRootErrorCode.NOT_ENOUGH_SIDECARS_RECEIVED) {
              excludedPeers.add(peerId);
            }
          }
        }
      } catch (e) {
        this.logger.debug(
          "Error downloading in BlockInputSync.fetchBlockInput",
          {slot, rootHex, attempt: i, peer: peerId, peerClient},
          e as Error
        );
        const downloadByRootMetrics = this.metrics?.blockInputSync.downloadByRoot;
        if (e instanceof DownloadByRootError) {
          const errorCode = e.type.code;
          downloadByRootMetrics?.error.inc({code: errorCode, client: peerClient});
          if (errorCode === DownloadByRootErrorCode.BELOW_FINALIZED_SLOT) {
            throw e;
          }
          if (
            errorCode === DownloadByRootErrorCode.MISSING_BLOCK_RESPONSE &&
            !isPendingBlockInput(cacheItem) &&
            this.peerBalancer.peersMeta.has(peerId)
          ) {
            cacheItem.peersWithoutBlock?.add(peerId);
          }
          // Low as in range sync, not Fatal as peers may serve unverified copies of a root with a bad signature
          if (
            errorCode === DownloadByRootErrorCode.MISMATCH_BLOCK_ROOT ||
            errorCode === DownloadByRootErrorCode.PROPOSAL_SIGNATURE_INVALID ||
            errorCode === DownloadByRootErrorCode.UNKNOWN_PROPOSER ||
            errorCode === DownloadByRootErrorCode.TOO_MANY_KZG_COMMITMENTS ||
            errorCode === DownloadByRootErrorCode.ATTESTER_SLASHINGS_DISABLED
          ) {
            this.network.reportPeer(peerId, PeerAction.LowToleranceError, errorCode);
          }
          // The block matched the requested root, so every peer would serve the same invalid block
          if (
            errorCode === DownloadByRootErrorCode.TOO_MANY_KZG_COMMITMENTS ||
            errorCode === DownloadByRootErrorCode.ATTESTER_SLASHINGS_DISABLED
          ) {
            throw e;
          }
          excludedPeers.add(peerId);
        } else if (e instanceof DataColumnSidecarValidationError) {
          const errorCode = e.type.code;
          downloadByRootMetrics?.error.inc({code: errorCode, client: peerClient});
          // Not PROPOSAL_SIGNATURE_INVALID or INCORRECT_HEADER_ROOT, which compares signatures too: the spec does not
          // require verifying the header signature of req/resp columns, so honest peers may serve a bad one
          switch (errorCode) {
            case DataColumnSidecarErrorCode.INCORRECT_BLOCK:
            case DataColumnSidecarErrorCode.INVALID_INDEX:
            case DataColumnSidecarErrorCode.INCORRECT_CELL_COUNT:
            case DataColumnSidecarErrorCode.INCORRECT_KZG_COMMITMENTS_COUNT:
            case DataColumnSidecarErrorCode.INCORRECT_KZG_PROOF_COUNT:
            case DataColumnSidecarErrorCode.INCLUSION_PROOF_INVALID:
            case DataColumnSidecarErrorCode.INVALID_KZG_PROOF_BATCH:
              this.network.reportPeer(peerId, PeerAction.LowToleranceError, errorCode);
          }
          excludedPeers.add(peerId);
        } else if (e instanceof RequestError) {
          // should look into req_resp metrics in this case
          downloadByRootMetrics?.error.inc({code: "req_resp", client: peerClient});
          const rateLimitedUntilMs = getRateLimitedUntilMs(e);
          if (rateLimitedUntilMs !== null) {
            deferredByRateLimit = true;
            this.peerBalancer.onRateLimited(peerId, rateLimitedUntilMs);
            this.scheduleRateLimitBackoffRetry();
          } else {
            switch (e.type.code) {
              case RequestErrorCode.REQUEST_RATE_LIMITED:
              case RequestErrorCode.RESP_RATE_LIMITED:
              case RequestErrorCode.REQUEST_SELF_RATE_LIMITED:
              case RequestErrorCode.REQUEST_TIMEOUT:
                // do not exclude peer for these errors
                break;
              default:
                excludedPeers.add(peerId);
                break;
            }
          }
        } else {
          // investigate if this happens
          downloadByRootMetrics?.error.inc({code: "unknown", client: peerClient});
          excludedPeers.add(peerId);
        }
      } finally {
        this.peerBalancer.onRequestCompleted(peerId);
      }

      const cacheItemRootHex = getBlockInputSyncCacheItemRootHex(cacheItem);
      // pruning may have dropped it mid-fetch
      if (this.pendingBlocks.has(cacheItemRootHex)) {
        // A partial download stays fetching while the next peer is asked, a pending entry would be fetched again
        this.pendingBlocks.set(
          cacheItemRootHex,
          cacheItem.status === PendingBlockInputStatus.pending
            ? {...cacheItem, status: PendingBlockInputStatus.fetching}
            : cacheItem
        );
      }

      if (cacheItem.status === PendingBlockInputStatus.downloaded) {
        // download was successful, no need to go with another peer, return
        const result = this.chain.forkChoice.hasBlockHex(cacheItem.blockInput.blockRootHex)
          ? FetchResult.SuccessLate
          : this.chain.forkChoice.hasBlockHex(cacheItem.blockInput.parentRootHex)
            ? FetchResult.SuccessResolved
            : FetchResult.SuccessMissingParent;
        this.metrics?.blockInputSync.fetchTime.observe({result}, Date.now() / 1000 - fetchStartSec);
        this.metrics?.blockInputSync.fetchPeers.set({result}, i);
        return cacheItem;
      }
    } // end while loop over peers

    const message = `Error fetching BlockInput with slot=${slot} root=${rootHex} after ${i - 1} attempts.`;

    if (
      isPendingBlockInput(cacheItem) &&
      isBlockInputColumns(cacheItem.blockInput) &&
      cacheItem.blockInput.hasBlockAndAllData()
    ) {
      // Peers cannot serve the remaining columns now, half of them is enough to reconstruct the rest
      this.logger.verbose("BlockInputSync.fetchBlockInput: reconstructing columns peers could not serve", {
        slot,
        rootHex,
        missing: cacheItem.blockInput.getMissingSampledColumnMeta().missing.length,
      });
      this.chain.columnReconstructionTracker.triggerColumnReconstruction(cacheItem.blockInput);
      cacheItem = {...cacheItem, status: PendingBlockInputStatus.downloaded, timeSyncedSec: Date.now() / 1000};
      if (this.pendingBlocks.has(rootHex)) {
        this.pendingBlocks.set(rootHex, cacheItem);
      }
      const result = this.chain.forkChoice.hasBlockHex(cacheItem.blockInput.parentRootHex)
        ? FetchResult.SuccessResolved
        : FetchResult.SuccessMissingParent;
      this.metrics?.blockInputSync.fetchTime.observe({result}, Date.now() / 1000 - fetchStartSec);
      this.metrics?.blockInputSync.fetchPeers.set({result}, i - 1);
      return cacheItem;
    }

    const retryAt = deferredByRateLimit ? this.peerBalancer.getNextRateLimitRetryAt() : null;
    if (retryAt !== null) {
      throw new UnknownBlockRateLimitedError(`${message} Peers are rate-limited.`, retryAt);
    }

    if (!isPendingBlockInput(cacheItem)) {
      throw Error(`${message} No block and no data was found.`);
    }

    if (!cacheItem.blockInput.hasBlock()) {
      throw new Error(`${message} Block was not found.`);
    }

    if (isBlockInputColumns(cacheItem.blockInput)) {
      const missing = cacheItem.blockInput.getMissingSampledColumnMeta().missing;
      if (missing.length) {
        throw new Error(`${message} Missing column indices=${prettyPrintIndices(missing)}.`);
      }
    }

    this.metrics?.blockInputSync.fetchTime.observe(
      {result: FetchResult.FailureMaxAttempts},
      Date.now() / 1000 - fetchStartSec
    );
    this.metrics?.blockInputSync.fetchPeers.set({result: FetchResult.FailureMaxAttempts}, i - 1);

    throw Error(message);
  }

  // Once a parent payload is invalid, every descendant waiting on that payload lineage becomes unrecoverable too.
  private removePendingPayloadAndDescendants(rootHex: RootHex, headReason: DroppedItemReason): void {
    if (this.pendingPayloads.delete(rootHex)) {
      this.metrics?.blockInputSync.removedPayloads.inc({reason: headReason}, 1);
    }

    const badPendingBlocks = getAllDescendantBlocks(rootHex, this.pendingBlocks);
    for (const block of badPendingBlocks) {
      const descendantRootHex = getBlockInputSyncCacheItemRootHex(block);
      if (this.pendingBlocks.delete(descendantRootHex)) {
        this.metrics?.blockInputSync.removedBlocks.inc({reason: DroppedItemReason.invalidParent}, 1);
      }
      if (this.pendingPayloads.delete(descendantRootHex)) {
        this.metrics?.blockInputSync.removedPayloads.inc({reason: DroppedItemReason.invalidParent}, 1);
      }
      this.chain.seenBlockInputCache.prune(descendantRootHex);
      this.logger.debug("Removing pending descendant after invalid parent payload", {
        slot: getBlockInputSyncCacheItemSlot(block),
        blockRoot: descendantRootHex,
        parentPayloadRoot: rootHex,
      });
    }
  }

  /**
   * Same as `removeAndBanAllDescendants`, and downscores every peer that referenced or served a banned item, once per
   * peer. Only call for consensus-layer invalidity, never for an INVALID execution payload:
   * https://github.com/ethereum/consensus-specs/blob/master/specs/bellatrix/p2p-interface.md#the-reqresp-domain
   */
  private removeAndDownScoreAllDescendants(block: BlockInputSyncCacheItem, headReason: DroppedItemReason): void {
    const peersToReport = new Set<PeerIdStr>();
    for (const bannedBlock of this.removeAndBanAllDescendants(block, headReason)) {
      for (const peerIdStr of bannedBlock.peerIdStrings) {
        peersToReport.add(peerIdStr);
      }
    }

    for (const peerIdStr of peersToReport) {
      this.network.reportPeer(peerIdStr, PeerAction.LowToleranceError, headReason);
    }
  }

  /**
   * Removes `block` and all its pending descendants and bans their roots in `knownBadBlocks`. Only call when the chain
   * is provably bad: a banned root is never searched for again. Returns the banned items.
   */
  private removeAndBanAllDescendants(
    block: BlockInputSyncCacheItem,
    headReason: DroppedItemReason
  ): BlockInputSyncCacheItem[] {
    const bannedBlocks: BlockInputSyncCacheItem[] = [];
    for (const badBlock of this.removeAllDescendants(block, headReason, DroppedItemReason.invalidParent)) {
      const rootHex = getBlockInputSyncCacheItemRootHex(badBlock);
      // a gossip import may race a failing sync path, never ban a root fork choice has imported
      if (this.chain.forkChoice.hasBlockHex(rootHex)) {
        continue;
      }
      this.knownBadBlocks.add(rootHex);
      bannedBlocks.push(badBlock);
      this.logger.debug("Banning unknown block", {
        slot: getBlockInputSyncCacheItemSlot(badBlock),
        root: rootHex,
        reason: headReason,
        peerIdStrings: Array.from(badBlock.peerIdStrings)
          .map((id) => prettyPrintPeerIdStr(id))
          .join(","),
      });
    }

    pruneSetToMax(this.knownBadBlocks, MAX_KNOWN_BAD_BLOCKS);
    return bannedBlocks;
  }

  private removeAllDescendants(
    block: BlockInputSyncCacheItem,
    headReason: DroppedItemReason,
    descendantReason: DroppedItemReason = DroppedItemReason.invalidParent
  ): BlockInputSyncCacheItem[] {
    const rootHex = getBlockInputSyncCacheItemRootHex(block);
    // Get all blocks that are a descendant of this one (index 0 is the head item itself)
    const badPendingBlocks = [block, ...getAllDescendantBlocks(rootHex, this.pendingBlocks)];

    for (const [i, block] of badPendingBlocks.entries()) {
      const rootHex = getBlockInputSyncCacheItemRootHex(block);
      const reason = i === 0 ? headReason : descendantReason;
      if (this.pendingBlocks.delete(rootHex)) {
        this.metrics?.blockInputSync.removedBlocks.inc({reason}, 1);
      }
      if (this.pendingPayloads.delete(rootHex)) {
        this.metrics?.blockInputSync.removedPayloads.inc({reason}, 1);
      }
      this.chain.seenBlockInputCache.prune(rootHex);
      // Keep PayloadEnvelopeInput resident in the seen cache for consistency with the
      // importBlock()-owned lifecycle.
      this.logger.debug("Removing bad/unknown/incomplete BlockInputSyncCacheItem", {
        slot: getBlockInputSyncCacheItemSlot(block),
        root: rootHex,
      });
    }

    return badPendingBlocks;
  }

  private getMaxDownloadAttempts(): number {
    if (this.config.getForkSeq(this.chain.clock.currentSlot) < ForkSeq.fulu) {
      return MAX_ATTEMPTS_PER_BLOCK;
    }

    // TODO: I consider max 20 downloads per block for a supernode is enough for devnets
    // review this computation for public testnets or mainnet
    return Math.min(
      20,
      (MAX_ATTEMPTS_PER_BLOCK * this.network.custodyConfig.sampleGroups.length) / this.config.SAMPLES_PER_SLOT
    );
  }
}

/**
 * Class to track active byRoots requests and balance them across eligible peers.
 */
export class UnknownBlockPeerBalancer {
  readonly peersMeta: Map<PeerIdStr, PeerSyncMeta>;
  readonly activeRequests: Map<PeerIdStr, number>;
  readonly rateLimitedUntilByPeer: Map<PeerIdStr, number>;
  readonly requestTimesByPeer: Map<PeerIdStr, number[]>;
  readonly speculativeRequestTimesByPeer: Map<PeerIdStr, number[]>;

  constructor() {
    this.peersMeta = new Map();
    this.activeRequests = new Map();
    this.rateLimitedUntilByPeer = new Map();
    this.requestTimesByPeer = new Map();
    this.speculativeRequestTimesByPeer = new Map();
  }

  /** Trigger on each peer re-status */
  onPeerConnected(peerId: PeerIdStr, syncMeta: PeerSyncMeta): boolean {
    const previous = this.peersMeta.get(peerId);
    this.peersMeta.set(peerId, syncMeta);

    if (!this.activeRequests.has(peerId)) {
      this.activeRequests.set(peerId, 0);
    }
    return previous !== undefined && !this.hasSamePeerSyncMeta(previous, syncMeta);
  }

  private hasSamePeerSyncMeta(previous: PeerSyncMeta, current: PeerSyncMeta): boolean {
    return (
      previous.earliestAvailableSlot === current.earliestAvailableSlot &&
      previous.custodyColumns.length === current.custodyColumns.length &&
      previous.custodyColumns.every((column) => current.custodyColumns.includes(column))
    );
  }

  onPeerDisconnected(peerId: PeerIdStr): void {
    this.peersMeta.delete(peerId);
    this.activeRequests.delete(peerId);
    this.rateLimitedUntilByPeer.delete(peerId);
    this.requestTimesByPeer.delete(peerId);
    this.speculativeRequestTimesByPeer.delete(peerId);
  }

  /** Reset all tracked peer state, e.g. when BlockInputSync unsubscribes from the network. */
  clear(): void {
    this.peersMeta.clear();
    this.activeRequests.clear();
    this.rateLimitedUntilByPeer.clear();
    this.requestTimesByPeer.clear();
    this.speculativeRequestTimesByPeer.clear();
  }

  onRateLimited(peerId: PeerIdStr, rateLimitedUntilMs: number): void {
    this.rateLimitedUntilByPeer.set(peerId, rateLimitedUntilMs);
  }

  getNextRateLimitRetryAt(
    pendingColumns?: Set<number>,
    excludedPeers?: Set<PeerIdStr>,
    now = Date.now()
  ): number | null {
    let retryAt: number | null = null;

    for (const [peerId, rateLimitedUntil] of this.rateLimitedUntilByPeer.entries()) {
      if (rateLimitedUntil <= now) {
        this.rateLimitedUntilByPeer.delete(peerId);
        continue;
      }

      if (excludedPeers?.has(peerId)) {
        continue;
      }

      const syncMeta = this.peersMeta.get(peerId);
      if (syncMeta === undefined) {
        this.rateLimitedUntilByPeer.delete(peerId);
        continue;
      }

      if (pendingColumns !== undefined && !this.peerHasPendingColumns(syncMeta, pendingColumns)) {
        continue;
      }

      retryAt = Math.min(retryAt ?? rateLimitedUntil, rateLimitedUntil);
    }

    return retryAt;
  }

  /**
   * called from fetchBlockInput()/fetchPayloadInput() with a block/payload root.
   * excludedPeers are the peers that we requested already so we don't want to try again
   * pendingColumns is empty for prefulu, or the 1st time we we download a block by root
   * preferredPeers are the peers NetworkProcessor told us gossiped this root (from
   *   pendingBlock/cacheItem.peerIdStrings). They are preferred but not required.
   */
  bestPeerForPendingColumns(
    pendingColumns: Set<number>,
    excludedPeers: Set<PeerIdStr>,
    preferredPeers?: Set<PeerIdStr>,
    now = Date.now(),
    speculative = false
  ): PeerSyncMeta | null {
    const eligiblePeers = this.filterPeers(pendingColumns, excludedPeers, now, speculative);
    if (eligiblePeers.length === 0) {
      return null;
    }

    const sortedEligiblePeers = sortBy(
      shuffle(eligiblePeers),
      // 1st key: prefer peers we heard about this root from
      (peerId) => (preferredPeers?.has(peerId) ? 0 : 1),
      // 2nd key (tiebreak): prefer peers with least active req
      (peerId) => this.activeRequests.get(peerId) ?? 0
    );

    const bestPeerId = sortedEligiblePeers[0];
    this.onRequest(bestPeerId, now, speculative);
    return this.peersMeta.get(bestPeerId) ?? null;
  }

  /**
   * Consumers don't need to call this method directly, it is called internally by bestPeer*() methods
   * make this public for testing
   */
  onRequest(peerId: PeerIdStr, now = Date.now(), speculative = false): void {
    this.activeRequests.set(peerId, (this.activeRequests.get(peerId) ?? 0) + 1);

    const requestTimes = (this.requestTimesByPeer.get(peerId) ?? []).filter(
      (time) => now - time < REQUESTS_PER_PEER_WINDOW_MS
    );
    requestTimes.push(now);
    this.requestTimesByPeer.set(peerId, requestTimes);
    if (speculative) {
      const speculativeTimes = (this.speculativeRequestTimesByPeer.get(peerId) ?? []).filter(
        (time) => now - time < REQUESTS_PER_PEER_WINDOW_MS
      );
      speculativeTimes.push(now);
      this.speculativeRequestTimesByPeer.set(peerId, speculativeTimes);
    }
    if (requestTimes.length >= MAX_REQUESTS_PER_PEER) {
      const budgetUntilMs = requestTimes[0] + REQUESTS_PER_PEER_WINDOW_MS;
      this.onRateLimited(peerId, Math.max(this.rateLimitedUntilByPeer.get(peerId) ?? 0, budgetUntilMs));
    }
  }

  /**
   * Consumers should call this method when a request is completed for a peer.
   */
  onRequestCompleted(peerId: PeerIdStr): void {
    this.activeRequests.set(peerId, Math.max(0, (this.activeRequests.get(peerId) ?? 1) - 1));
  }

  getTotalActiveRequests(): number {
    let totalActiveRequests = 0;
    for (const count of this.activeRequests.values()) {
      totalActiveRequests += count;
    }
    return totalActiveRequests;
  }

  private filterPeers(
    pendingDataColumns: Set<number>,
    excludedPeers: Set<PeerIdStr>,
    now: number,
    speculative: boolean
  ): PeerIdStr[] {
    let maxColumnCount = 0;
    const considerPeers: {peerId: PeerIdStr; columnCount: number}[] = [];
    for (const [peerId, syncMeta] of this.peersMeta.entries()) {
      if (excludedPeers.has(peerId)) {
        // made request to this peer already
        continue;
      }

      const rateLimitedUntil = this.rateLimitedUntilByPeer.get(peerId);
      if (rateLimitedUntil !== undefined) {
        if (now < rateLimitedUntil) {
          continue;
        }
        this.rateLimitedUntilByPeer.delete(peerId);
      }

      const activeRequests = this.activeRequests.get(peerId) ?? 0;
      if (activeRequests >= MAX_CONCURRENT_REQUESTS) {
        // should return peer with no more than MAX_CONCURRENT_REQUESTS active requests
        continue;
      }

      if (
        speculative &&
        (this.speculativeRequestTimesByPeer.get(peerId) ?? []).filter(
          (time) => now - time < REQUESTS_PER_PEER_WINDOW_MS
        ).length >= MAX_SPECULATIVE_REQUESTS_PER_PEER
      ) {
        continue;
      }

      if (!this.peerHasPendingColumns(syncMeta, pendingDataColumns)) {
        continue;
      }

      if (pendingDataColumns.size === 0) {
        considerPeers.push({peerId, columnCount: 0});
        continue;
      }

      // find peers that have custody columns that we need
      const {custodyColumns: peerColumns} = syncMeta;
      // check if the peer has all needed columns
      // get match
      const columns = peerColumns.reduce((acc, elem) => {
        if (pendingDataColumns.has(elem)) {
          acc.push(elem);
        }
        return acc;
      }, [] as number[]);

      if (columns.length > 0) {
        if (columns.length > maxColumnCount) {
          maxColumnCount = columns.length;
        }
        considerPeers.push({peerId, columnCount: columns.length});
      }
    } // end for

    const eligiblePeers: PeerIdStr[] = [];
    for (const {peerId, columnCount} of considerPeers) {
      if (columnCount === maxColumnCount) {
        eligiblePeers.push(peerId);
      }
    }

    return eligiblePeers;
  }

  private peerHasPendingColumns(syncMeta: PeerSyncMeta, pendingDataColumns: Set<number>): boolean {
    if (pendingDataColumns.size === 0) {
      return true;
    }

    return syncMeta.custodyColumns.some((column) => pendingDataColumns.has(column));
  }
}
