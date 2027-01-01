import {EventEmitter} from "node:events";
import {StrictEventEmitter} from "strict-event-emitter-types";
import {BeaconConfig} from "@lodestar/config";
import {isForkPostGloas} from "@lodestar/params";
import {IBeaconStateViewGloas, computeStartSlotAtEpoch, isStatePostGloas} from "@lodestar/state-transition";
import {Epoch, Slot, Status, fulu, ssz} from "@lodestar/types";
import {Logger, byteArrayEquals, prettyPrintIndices, toHex, toRootHex} from "@lodestar/utils";
import {IBlockInput} from "../../chain/blocks/blockInput/types.js";
import {PayloadError, PayloadErrorCode} from "../../chain/blocks/importExecutionPayload.js";
import {AttestationImportOpt, ImportBlockOpts} from "../../chain/blocks/index.js";
import {PayloadEnvelopeInput, PayloadEnvelopeInputSource} from "../../chain/blocks/payloadEnvelopeInput/index.js";
import {assertLinearChainSegment} from "../../chain/blocks/utils/chainSegment.js";
import {verifyExecutionPayloadEnvelopeSignature} from "../../chain/blocks/verifyExecutionPayloadEnvelope.js";
import {
  BlockError,
  BlockErrorCode,
  BlockGossipError,
  DataColumnSidecarErrorCode,
  DataColumnSidecarValidationError,
} from "../../chain/errors/index.js";
import {IBeaconChain} from "../../chain/index.js";
import {verifyBlockProposerSignature} from "../../chain/validation/block.js";
import {Metrics} from "../../metrics/index.js";
import {INetwork} from "../../network/index.js";
import {PeerIdStr} from "../../util/peerId.js";
import {
  DownloadByRangeError,
  DownloadByRangeErrorCode,
  ParentPayload,
  cacheByRangeResponses,
  downloadByRange,
} from "../utils/downloadByRange.js";
import {RangeSyncType, getRangeSyncTarget, rangeSyncTypes} from "../utils/remoteSyncType.js";
import {ChainTarget, SyncChain, SyncChainDebugState, SyncChainFns} from "./chain.js";
import {updateChains} from "./utils/index.js";

export enum RangeSyncEvent {
  completedChain = "RangeSync-completedChain",
}

type RangeSyncEvents = {
  [RangeSyncEvent.completedChain]: () => void;
};

type RangeSyncEmitter = StrictEventEmitter<EventEmitter, RangeSyncEvents>;

export enum RangeSyncStatus {
  /** A finalized chain is being synced */
  Finalized,
  /** There are no finalized chains and we are syncing one more head chains */
  Head,
  /** There are no head or finalized chains and no long range sync is in progress */
  Idle,
}

type RangeSyncState =
  | {status: RangeSyncStatus.Finalized; target: ChainTarget}
  | {status: RangeSyncStatus.Head; targets: ChainTarget[]}
  | {status: RangeSyncStatus.Idle};

export type RangeSyncModules = {
  chain: IBeaconChain;
  network: INetwork;
  metrics: Metrics | null;
  config: BeaconConfig;
  logger: Logger;
};

export type RangeSyncOpts = {
  disableProcessAsChainSegment?: boolean;
};

/**
 * RangeSync groups peers by their `status` into static target `SyncChain` instances
 * Peers on each chain will be queried for batches until reaching their target.
 *
 * Not all SyncChain-s will sync at once, and are grouped by sync type:
 * - Finalized Chain Sync
 * - Head Chain Sync
 *
 * ### Finalized Chain Sync
 *
 * At least one peer's status finalized checkpoint is greater than ours. Then we'll form
 * a chain starting from our finalized epoch, or our anchor's epoch if the anchor is not finalized,
 * and sync up to their finalized checkpoint.
 * - Only one finalized chain can sync at a time
 * - The finalized chain with the largest peer pool takes priority
 * - As peers' status progresses we will switch to a SyncChain with a better target
 *
 * ### Head Chain Sync
 *
 * If no Finalized Chain Sync is active, and the peer's STATUS head is beyond
 * `SLOT_IMPORT_TOLERANCE`, then we'll form a chain starting from the peer's finalized epoch, or our
 * anchor's epoch if the anchor is not finalized, and sync up to their head.
 * - More than one head chain can sync in parallel
 * - If there are many head chains the ones with more peers take priority
 */
export class RangeSync extends (EventEmitter as {new (): RangeSyncEmitter}) {
  private readonly chain: IBeaconChain;
  private readonly network: INetwork;
  private readonly metrics: Metrics | null;
  private readonly config: BeaconConfig;
  private readonly logger: Logger;
  /** There is a single chain per type, 1 finalized sync, 1 head sync */
  private readonly chains = new Map<RangeSyncType, SyncChain>();

  private opts?: RangeSyncOpts;

  constructor(modules: RangeSyncModules, opts?: RangeSyncOpts) {
    super();
    const {chain, network, metrics, config, logger} = modules;
    this.chain = chain;
    this.network = network;
    this.metrics = metrics;
    this.config = config;
    this.logger = logger;
    this.opts = opts;

    if (metrics) {
      metrics.syncStatus.addCollect(() => this.scrapeMetrics(metrics));
      metrics.syncRange.headSyncPeers.addCollect(() => {
        // Gauges retain their last set value, so a removed chain would keep reporting stale
        // per-column peer counts (finalizedSyncPeers especially, as it is rarely recreated once
        // synced)
        metrics.syncRange.headSyncPeers.reset();
        metrics.syncRange.finalizedSyncPeers.reset();
        for (const syncChain of this.chains.values()) {
          syncChain.scrapeMetrics(metrics);
        }
      });
    }
  }

  /** Throw / return all AsyncGenerators inside every SyncChain instance */
  close(): void {
    for (const chain of this.chains.values()) {
      chain.remove();
    }
  }

  /**
   * A peer with a relevant STATUS message has been found, which also is advanced from us.
   * Add this peer to an existing chain or create a new one. The update the chains status.
   */
  addPeer(peerId: PeerIdStr, localStatus: Status, peerStatus: Status): void {
    // Compute if we should do a Finalized or Head sync with this peer
    const {syncType, startEpoch, target} = getRangeSyncTarget(localStatus, peerStatus, this.chain);
    this.logger.debug("Sync peer joined", {
      peer: peerId,
      syncType,
      startEpoch,
      targetSlot: target.slot,
      targetRoot: toRootHex(target.root),
      localHeadSlot: localStatus.headSlot,
      earliestAvailableSlot: (peerStatus as fulu.Status).earliestAvailableSlot ?? Infinity,
    });

    // If the peer existed in any other chain, remove it.
    // re-status'd peers can exist in multiple finalized chains, only one sync at a time
    if (syncType === RangeSyncType.Head) {
      this.removePeer(peerId);
    }

    this.addPeerOrCreateChain(startEpoch, target, peerId, syncType);
    this.update(localStatus.finalizedEpoch);
  }

  /**
   * Remove this peer from all head and finalized chains. A chain may become peer-empty and be dropped
   */
  removePeer(peerId: PeerIdStr): void {
    for (const syncChain of this.chains.values()) {
      syncChain.removePeer(peerId);
    }
  }

  /**
   * Compute the current RangeSync state, not cached
   */
  get state(): RangeSyncState {
    const syncingHeadTargets: ChainTarget[] = [];
    for (const chain of this.chains.values()) {
      if (chain.isSyncing) {
        if (chain.syncType === RangeSyncType.Finalized) {
          return {status: RangeSyncStatus.Finalized, target: chain.target};
        }
        syncingHeadTargets.push(chain.target);
      }
    }

    if (syncingHeadTargets.length > 0) {
      return {status: RangeSyncStatus.Head, targets: syncingHeadTargets};
    }
    return {status: RangeSyncStatus.Idle};
  }

  /** Full debug state for lodestar API */
  getSyncChainsDebugState(): SyncChainDebugState[] {
    return Array.from(this.chains.values())
      .map((syncChain) => syncChain.getDebugState())
      .reverse(); // Newest additions first
  }

  /** Convenience method for `SyncChain` */
  private processChainSegment: SyncChainFns["processChainSegment"] = async (blocks, payloadEnvelopes, syncType) => {
    // Not trusted, verify signatures
    const flags: ImportBlockOpts = {
      // Only skip importing attestations for finalized sync. For head sync attestation are valuable.
      // Importing attestations also triggers a head update, see https://github.com/ChainSafe/lodestar/issues/3804
      // TODO: Review if this is okay, can we prevent some attacks by importing attestations?
      importAttestations: syncType === RangeSyncType.Finalized ? AttestationImportOpt.Skip : undefined,
      // Ignores ALREADY_KNOWN or GENESIS_BLOCK errors, and continues with the next block in chain segment
      ignoreIfKnown: true,
      // Ignore WOULD_REVERT_FINALIZED_SLOT error, continue with the next block in chain segment
      ignoreIfFinalized: true,
      // We won't attest to this block so it's okay to ignore a SYNCING message from execution layer
      fromRangeSync: true,
      // when this runs, syncing is the most important thing and gossip is not likely to run
      // so we can utilize worker threads to verify signatures
      blsVerifyOnMainThread: false,
    };

    try {
      if (this.opts?.disableProcessAsChainSegment) {
        // Should only be used for debugging or testing
        for (const block of blocks) {
          await this.chain.processBlock(block, flags);
          const payloadEnvelope = payloadEnvelopes?.get(block.slot);
          if (payloadEnvelope?.hasPayloadEnvelope()) {
            await this.chain.processExecutionPayload(payloadEnvelope);
          }
        }
      } else {
        const {orphaned, skipped} = await this.chain.processChainSegment(blocks, payloadEnvelopes, flags);
        // We log orphaned payloads to work with different clients
        // in the future, consider applying penalties in certain conditions
        // make sure the payload source was from range sync in that case
        for (const {slot, payloadEnvelopeInput} of orphaned) {
          const {peerIdStr, source} = payloadEnvelopeInput.getPayloadEnvelopeSource();
          let client = "unknown";
          if (peerIdStr !== undefined) {
            try {
              client = this.getConnectedPeerSyncMeta(peerIdStr).client;
            } catch {
              // peer disconnected since serving the envelope, keep "unknown"
            }
          }
          this.logger.debug("Orphaned payload envelope in range sync batch", {
            slot,
            root: payloadEnvelopeInput.blockRootHex,
            peer: peerIdStr ?? "unknown",
            source,
            client,
            skipped,
          });
        }
      }
    } catch (e) {
      if (
        e instanceof PayloadError &&
        (e.type.code === PayloadErrorCode.INVALID_SIGNATURE ||
          e.type.code === PayloadErrorCode.ENVELOPE_VERIFICATION_ERROR ||
          e.type.code === PayloadErrorCode.EXECUTION_ENGINE_INVALID)
      ) {
        const {payloadInput} = e;
        const {peerIdStr, source} = payloadInput.getPayloadEnvelopeSource();
        let client = "unknown";
        if (peerIdStr !== undefined) {
          try {
            client = this.getConnectedPeerSyncMeta(peerIdStr).client;
          } catch {
            // peer disconnected since serving the envelope, keep "unknown"
          }
        }
        this.logger.debug("Removing invalid payload envelope in range sync batch", {
          slot: payloadInput.slot,
          root: payloadInput.blockRootHex,
          peer: peerIdStr ?? "unknown",
          source,
          client,
          code: e.type.code,
        });
        // The batch is downloaded again, it would otherwise reuse the cached envelope and fail the same way
        this.chain.seenPayloadEnvelopeInputCache.removeEnvelope(payloadInput);
      }
      throw e;
    }
  };

  private downloadByRange: SyncChainFns["downloadByRange"] = async (peer, batch) => {
    const batchBlocks = batch.getBlocks();
    const requests = batch.getRequestsForPeer(peer);
    const parentPayload = requests.parentPayloadRequest ? batch.getParentPayload() : undefined;
    const {result, warnings} = await downloadByRange({
      config: this.config,
      rejectAttesterSlashings: this.chain.opts.rejectAttesterSlashings,
      network: this.network,
      logger: this.logger,
      peerIdStr: peer.peerId,
      batchBlocks,
      parentPayload,
      peerDasMetrics: this.chain.metrics?.peerDas,
      ...requests,
    });
    const {responses, payloadEnvelopes: downloadedPayloadEnvelopes} = result;
    const existingPayloadEnvelopes = await this.removeInvalidEnvelopes(batch.getPayloadEnvelopes(), [
      ...(responses.validatedBlocks ?? []).map(({blockRoot}) => blockRoot),
      ...Array.from(downloadedPayloadEnvelopes?.values() ?? [], ({message}) => message.beaconBlockRoot),
    ]);
    const {blocks, payloadEnvelopes, signatureMismatch} = cacheByRangeResponses({
      cache: this.chain.seenBlockInputCache,
      seenPayloadEnvelopeInputCache: this.chain.seenPayloadEnvelopeInputCache,
      peerIdStr: peer.peerId,
      responses,
      batchBlocks,
      downloadedPayloadEnvelopes,
      existingPayloadEnvelopes,
      parentPayload,
      custodyConfig: this.chain.custodyConfig,
      seenTimestampSec: Date.now() / 1000,
    });

    if (signatureMismatch !== null) {
      const {blockInput, columnSidecar} = signatureMismatch;
      const block = blockInput.getBlock();
      let isValidBlockSignature: boolean | null = true;
      try {
        await verifyBlockProposerSignature(this.chain, block, blockInput.blockRootHex);
      } catch (e) {
        isValidBlockSignature =
          e instanceof BlockGossipError && e.type.code === BlockErrorCode.PROPOSAL_SIGNATURE_INVALID ? false : null;
      }

      if (isValidBlockSignature) {
        throw new DataColumnSidecarValidationError(
          {
            code: DataColumnSidecarErrorCode.INCORRECT_BLOCK,
            slot: blockInput.slot,
            columnIndex: columnSidecar.index,
            expected: toHex(block.signature),
            actual: toHex(columnSidecar.signedBlockHeader.signature),
          },
          "DataColumnSidecar header signature doesn't match block signature"
        );
      }

      // Later downloads reuse a cached block, evict it and the other unverified blocks of a peer
      // proven to serve invalid signatures
      const blockPeer = isValidBlockSignature === false ? blockInput.getBlockSource().peerIdStr : undefined;
      const cache = this.chain.seenBlockInputCache;
      for (const b of blocks) {
        const isSuspect = b === blockInput || (blockPeer !== undefined && b.getBlockSource().peerIdStr === blockPeer);
        if (
          isSuspect &&
          cache.get(b.blockRootHex) === b &&
          !cache.isVerifiedProposerSignature(b.slot, b.blockRootHex, b.getBlock().signature)
        ) {
          cache.remove(b.blockRootHex);
        }
      }
      throw new DownloadByRangeError({
        code: DownloadByRangeErrorCode.INVALID_CACHED_BLOCK,
        slot: blockInput.slot,
        blockRoot: blockInput.blockRootHex,
        blockPeer,
      });
    }

    const segmentBlocks = blocks.filter((b) => b.hasBlock()).sort((a, b) => a.slot - b.slot);
    const envelopeSlots = payloadEnvelopes
      ? Array.from(payloadEnvelopes.entries())
          .filter(([, pi]) => pi.hasPayloadEnvelope())
          .map(([slot]) => slot)
          .sort((a, b) => a - b)
      : [];
    this.logger.verbose("downloadByRange batch ready", {
      peer: peer.peerId,
      blockSlots: prettyPrintIndices(segmentBlocks.map((b) => b.slot)),
      envelopeSlots: prettyPrintIndices(envelopeSlots),
      ...batch.getMetadata(),
    });

    if (segmentBlocks.length > 1) {
      try {
        assertLinearChainSegment(this.config, segmentBlocks, payloadEnvelopes, null);
      } catch (err) {
        if (err instanceof BlockError) {
          this.logger.debug(
            "downloadByRange segment validation failed",
            {
              peer: peer.peerId,
              reason: err.type.code,
              slot: err.signedBlock.message.slot,
              detail: JSON.stringify(err.type),
              ...batch.getMetadata(),
            },
            err
          );
          // with this error, the peer will be penalized inside SyncChain
          throw new DownloadByRangeError({
            code: DownloadByRangeErrorCode.INVALID_CHAIN_SEGMENT,
            slot: err.signedBlock.message.slot,
            reason: err.type.code,
          });
        }

        throw err;
      }
    }

    return {result: {blocks, payloadEnvelopes}, warnings};
  };

  /**
   * Envelopes received by range are cached before their signature is verified. Verify those of the downloaded blocks
   * that are cached already and remove them unless they are valid, they would be used instead of the downloaded ones.
   */
  private async removeInvalidEnvelopes(
    batchInputs: Map<Slot, PayloadEnvelopeInput> | null,
    downloadedRoots: Uint8Array[]
  ): Promise<Map<Slot, PayloadEnvelopeInput>> {
    const cache = this.chain.seenPayloadEnvelopeInputCache;
    const payloadInputs = new Map(batchInputs);
    const inputByRoot = new Map(Array.from(payloadInputs.values(), (input) => [input.blockRootHex, input]));

    await Promise.all(
      Array.from(new Set(downloadedRoots.map(toRootHex)), async (blockRootHex) => {
        const input = inputByRoot.get(blockRootHex) ?? cache.get(blockRootHex);
        if (
          !input?.hasPayloadEnvelope() ||
          input.getPayloadEnvelopeSource().source !== PayloadEnvelopeInputSource.byRange ||
          (await this.isValidEnvelope(input))
        ) {
          return;
        }
        const withoutEnvelope = cache.removeEnvelope(input);
        if (inputByRoot.has(blockRootHex)) {
          payloadInputs.set(input.slot, withoutEnvelope);
        }
      })
    );
    return payloadInputs;
  }

  /** Only the builder of the bid can sign a valid envelope, its signature covers all other fields */
  private async isValidEnvelope(input: PayloadEnvelopeInput): Promise<boolean> {
    const envelope = input.getPayloadEnvelope();
    if (envelope.message.builderIndex !== input.getBuilderIndex()) {
      return false;
    }
    try {
      return await verifyExecutionPayloadEnvelopeSignature(
        this.config,
        this.chain.getHeadState() as IBeaconStateViewGloas,
        envelope,
        input.proposerIndex,
        this.chain.bls
      );
    } catch {
      // Could not be verified, e.g. the head state is pre-Gloas or does not have the builder yet
      return false;
    }
  }

  private pruneBlockInputs: SyncChainFns["pruneBlockInputs"] = (blocks: IBlockInput[]) => {
    for (const block of blocks) {
      this.chain.seenBlockInputCache.prune(block.blockRootHex);
    }
  };

  /** Convenience method for `SyncChain` */
  private reportPeer: SyncChainFns["reportPeer"] = (peer, action, actionName) => {
    this.network.reportPeer(peer, action, actionName);
  };

  private getConnectedPeerSyncMeta: SyncChainFns["getConnectedPeerSyncMeta"] = (peerId) => {
    return this.network.getConnectedPeerSyncMeta(peerId);
  };

  /** Convenience method for `SyncChain` */
  private onSyncChainEnd: SyncChainFns["onEnd"] = (err, target) => {
    this.update(this.chain.forkChoice.getFinalizedCheckpoint().epoch);
    this.emit(RangeSyncEvent.completedChain);

    if (err === null && target !== null) {
      this.metrics?.syncRange.syncChainHighestTargetSlotCompleted.set(target.slot);
    }
  };

  private addPeerOrCreateChain(startEpoch: Epoch, target: ChainTarget, peer: PeerIdStr, syncType: RangeSyncType): void {
    let syncChain = this.chains.get(syncType);
    if (!syncChain) {
      // The first block of the first batch may build on the head's FULL variant before its payload is imported,
      // the batch then downloads the head's payload as dangling parent and validates it against the bid
      const headState = this.chain.getHeadState();
      let parentPayload: ParentPayload | undefined;
      // A pre-Gloas head block in a state upgraded to Gloas carried its own payload, no envelope follows it
      if (
        isStatePostGloas(headState) &&
        headState.latestBlockHeader.slot > 0 &&
        isForkPostGloas(this.config.getForkName(headState.latestBlockHeader.slot))
      ) {
        const header = ssz.phase0.BeaconBlockHeader.clone(headState.latestBlockHeader);
        if (byteArrayEquals(header.stateRoot, ssz.Root.defaultValue())) {
          header.stateRoot = headState.hashTreeRoot();
        }
        const headRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(header);
        const headSlot = headState.latestBlockHeader.slot;
        parentPayload = {
          blockRoot: headRoot,
          blockRootHex: toRootHex(headRoot),
          slot: headSlot,
          proposerIndex: headState.latestBlockHeader.proposerIndex,
          forkName: this.config.getForkName(headSlot),
          bid: (headState as IBeaconStateViewGloas).latestExecutionPayloadBid,
        };
      }

      syncChain = new SyncChain(
        startEpoch,
        target,
        syncType,
        {
          processChainSegment: this.processChainSegment,
          downloadByRange: this.downloadByRange,
          reportPeer: this.reportPeer,
          getConnectedPeerSyncMeta: this.getConnectedPeerSyncMeta,
          pruneBlockInputs: this.pruneBlockInputs,
          hasBlock: (blockRoot) => this.chain.forkChoice.hasBlock(blockRoot),
          onEnd: this.onSyncChainEnd,
        },
        {
          config: this.config,
          clock: this.chain.clock,
          logger: this.logger,
          custodyConfig: this.chain.custodyConfig,
          metrics: this.metrics,
        },
        parentPayload
      );
      this.chains.set(syncType, syncChain);

      this.metrics?.syncRange.syncChainsEvents.inc({syncType: syncChain.syncType, event: "add"});
      this.logger.debug("SyncChain added", {
        syncType,
        firstEpoch: syncChain.firstBatchEpoch,
        targetSlot: syncChain.target.slot,
        targetRoot: toRootHex(syncChain.target.root),
        peer,
      });
    }

    syncChain.addPeer(peer, target);
  }

  private update(localFinalizedEpoch: Epoch): void {
    const localFinalizedSlot = computeStartSlotAtEpoch(localFinalizedEpoch);

    // Remove chains that are out-dated, peer-empty, completed or failed
    for (const [id, syncChain] of this.chains.entries()) {
      // Checks if a Finalized or Head chain should be removed
      if (
        // Sync chain has completed syncing or encountered an error
        syncChain.isRemovable ||
        // Sync chain has no more peers to download from
        syncChain.peers === 0 ||
        // Outdated: our chain has progressed beyond this sync chain
        syncChain.target.slot < localFinalizedSlot ||
        this.chain.forkChoice.hasBlock(syncChain.target.root)
      ) {
        syncChain.remove();
        this.chains.delete(id);

        this.metrics?.syncRange.syncChainsEvents.inc({syncType: syncChain.syncType, event: "remove"});
        this.logger.debug("SyncChain removed", {
          id: syncChain.logId,
          localFinalizedSlot,
          lastValidatedSlot: syncChain.lastValidatedSlot,
          firstEpoch: syncChain.firstBatchEpoch,
          targetSlot: syncChain.target.slot,
          targetRoot: toRootHex(syncChain.target.root),
          validatedEpochs: syncChain.validatedEpochs,
        });

        // Re-status peers from successful chain. Potentially trigger a Head sync
        this.network
          .reStatusPeers(syncChain.getPeers())
          .catch((e) => this.logger.error("Error resyncing peers", {}, e));
      }
    }

    const {toStop, toStart} = updateChains(Array.from(this.chains.values()));

    for (const syncChain of toStop) {
      syncChain.stopSyncing();
      if (syncChain.isSyncing) {
        this.metrics?.syncRange.syncChainsEvents.inc({syncType: syncChain.syncType, event: "stop"});
      }
    }

    for (const syncChain of toStart) {
      syncChain.startSyncing(localFinalizedEpoch);
      if (!syncChain.isSyncing) {
        this.metrics?.syncRange.syncChainsEvents.inc({syncType: syncChain.syncType, event: "start"});
      }
    }
  }

  private scrapeMetrics(metrics: Metrics): void {
    metrics.syncRange.syncChainsPeers.reset();
    const syncChainsByType: Record<RangeSyncType, number> = {
      [RangeSyncType.Finalized]: 0,
      [RangeSyncType.Head]: 0,
    };

    for (const chain of this.chains.values()) {
      metrics.syncRange.syncChainsPeers.observe({syncType: chain.syncType}, chain.peers);
      syncChainsByType[chain.syncType]++;
    }

    for (const syncType of rangeSyncTypes) {
      metrics.syncRange.syncChains.set({syncType}, syncChainsByType[syncType]);
    }
  }
}
