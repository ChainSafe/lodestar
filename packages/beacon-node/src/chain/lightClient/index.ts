import {BitArray} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {ChainForkConfig} from "@lodestar/config";
import {
  EPOCHS_PER_SYNC_COMMITTEE_PERIOD,
  ForkName,
  ForkPostAltair,
  ForkPostBellatrix,
  ForkPostGloas,
  ForkPreGloas,
  ForkSeq,
  GENESIS_EPOCH,
  MIN_SYNC_COMMITTEE_PARTICIPANTS,
  SLOTS_PER_EPOCH,
  SYNC_COMMITTEE_SIZE,
  isForkPostGloas,
} from "@lodestar/params";
import {
  type IBeaconStateViewAltair,
  computeStartSlotAtEpoch,
  computeSyncPeriodAtSlot,
  executionPayloadToPayloadHeader,
} from "@lodestar/state-transition";
import {
  LightClientUpdateSummary,
  isBetterUpdate,
  toLightClientUpdateSummary,
  upgradeLightClientHeader,
} from "@lodestar/state-transition/light-client";
import {
  BeaconBlock,
  BeaconBlockBody,
  LightClientBootstrap,
  LightClientFinalityUpdate,
  LightClientHeader,
  LightClientOptimisticUpdate,
  LightClientUpdate,
  Root,
  RootHex,
  SSZTypesFor,
  Slot,
  SyncPeriod,
  altair,
  phase0,
  ssz,
} from "@lodestar/types";
import {Logger, MapDef, pruneSetToMax, toRootHex} from "@lodestar/utils";
import {IBeaconDb} from "../../db/index.js";
import {Metrics} from "../../metrics/index.js";
import {IClock} from "../../util/clock.js";
import {ChainEventEmitter} from "../emitter.js";
import {LightClientServerError, LightClientServerErrorCode} from "../errors/lightClientError.js";
import {
  getBlockBodyExecutionBlockHashProof,
  getBlockBodyExecutionHeaderProof,
  getCurrentSyncCommitteeBranch,
  getNextSyncCommitteeBranch,
} from "./proofs.js";
import {SyncCommitteeWitness} from "./types.js";

export type LightClientServerOpts = {
  /**
   * Test only. Keeps the server constructed but disables collection, `updateHead` and `initAnchor`,
   * for spec tests that drive the chain through deep reorgs without serving light clients.
   */
  disableLightClientServerCollection?: boolean;
  disableLightClientServer?: boolean;
  /**
   * Sync committee periods of per-block data to keep while finality stalls. The spec tests need 4
   * for the unaligned reorg vectors, which reconcile from period 3 back to period 0. Production keeps
   * 2, enough to keep the previous period complete across a boundary.
   */
  maxCachedSyncPeriods?: number;
};

type DependentRootHex = RootHex;
type BlockRooHex = RootHex;
type LightClientZeroFinality = Pick<LightClientUpdate, "finalityBranch" | "finalizedHeader">;

type LightClientServerModules = {
  config: ChainForkConfig;
  clock: IClock;
  db: IBeaconDb;
  metrics: Metrics | null;
  emitter: ChainEventEmitter;
  logger: Logger;
  signal: AbortSignal;
};

/**
 * Per block light client data, collected on import regardless of whether the block becomes head.
 *
 * `bestUpdateRoot` / `bestUpdateSummary` track the best update derivable from the branch ending at
 * this block. Which of them is served depends on fork choice, see `updateHead`.
 */
export type BlockLightClientCache = {
  attestedHeader: LightClientHeader;
  /** Precomputed root to prevent re-hashing */
  blockRoot: Uint8Array;
  parentRootHex: BlockRooHex;
  /** A best update may still use this proof after archival deletes the stored witness. */
  nextSyncCommitteeRoot: Root;
  nextSyncCommitteeBranch: Uint8Array[];
  syncAggregate: altair.SyncAggregate;
  signatureSlot: Slot;
  bestUpdateRoot: BlockRooHex | null;
  bestUpdateSummary: LightClientUpdateSummary | null;
  /** Latest slot signed by at least `MIN_SYNC_COMMITTEE_PARTICIPANTS` along this branch */
  latestSignatureSlot: Slot;
  finalizedCheckpoint: phase0.Checkpoint;
  finalityBranch: Uint8Array[];
  /**
   * Whether every block of this block's sync committee period on its branch, up to this block, was
   * collected. Without it, the best update along this branch only covers part of the period and must
   * not replace or remove what is served.
   */
  hasCompleteHistory: boolean;
};

/**
 * Values needed to collect an imported block, read from the block and its post state before queuing.
 * It holds no state or view, so queued collections never retain post states while imports outpace
 * collection.
 */
type CollectedBlockInput = {
  header: LightClientHeader;
  blockRoot: Root;
  parentRootHex: BlockRooHex;
  slot: Slot;
  parentBlockSlot: Slot;
  syncAggregate: altair.SyncAggregate;
  syncCommitteeWitness: SyncCommitteeWitness;
  /** Only read while it may still have to be stored, see `extractBlockInput` */
  currentSyncCommittee: altair.SyncCommittee | null;
  nextSyncCommittee: altair.SyncCommittee | null;
  finalizedCheckpoint: phase0.Checkpoint;
  finalityBranch: Uint8Array[];
};

/** Values read from an anchor's post state, so it can be dropped before the anchor is queued. */
export type LightClientAnchorData = {
  syncCommitteeWitness: SyncCommitteeWitness;
  currentSyncCommittee: altair.SyncCommittee;
  nextSyncCommittee: altair.SyncCommittee;
  finalizedCheckpoint: phase0.Checkpoint;
  finalityBranch: Uint8Array[];
};

export function extractAnchorData(postState: IBeaconStateViewAltair): LightClientAnchorData {
  const {epoch, root} = postState.finalizedCheckpoint;
  return {
    syncCommitteeWitness: postState.getSyncCommitteesWitness(),
    currentSyncCommittee: postState.currentSyncCommittee,
    nextSyncCommittee: postState.nextSyncCommittee,
    finalizedCheckpoint: {epoch, root: root.slice()},
    finalityBranch: postState.getFinalizedRootProof(),
  };
}

const MAX_CACHED_FINALIZED_HEADERS = 3;
/**
 * Default memory bound for the per block cache while finality stalls, in sync committee periods.
 * Two periods keep the previous period complete across a boundary. On mainnet that is 16384 slots,
 * about 2.3 days.
 *
 * A block collected after its parent was pruned by this bound has an incomplete history for the rest
 * of its period. `updateHead` then only replaces served updates of that period with better ones and
 * never removes them, so a deep reorg during stalled finality may keep serving older data until
 * finality resumes.
 */
const DEFAULT_MAX_CACHED_SYNC_PERIODS = 2;

/**
 * Compute and cache "init" proofs as the chain advances.
 * Will compute proofs for:
 * - All finalized blocks
 * - All non-finalized checkpoint blocks
 *
 * Params:
 * - How many epochs ago do you consider a re-org can happen? 10
 * - How many consecutive slots in a epoch you consider can be skipped? 32
 *
 * ### What data to store?
 *
 * An altair beacon state has 24 fields, with a depth of 5.
 * | field                 | gindex | index |
 * | --------------------- | ------ | ----- |
 * | finalizedCheckpoint   | 52     | 20    |
 * | currentSyncCommittee  | 54     | 22    |
 * | nextSyncCommittee     | 55     | 23    |
 *
 * Fields `currentSyncCommittee` and `nextSyncCommittee` are contiguous fields. Since they change its
 * more optimal to only store the witnesses different blocks of interest.
 *
 * ```ts
 * SyncCommitteeWitness = Container({
 *   witness: Vector[Bytes32, 4],
 *   currentSyncCommitteeRoot: Bytes32,
 *   nextSyncCommitteeRoot: Bytes32,
 * })
 * ```
 *
 * To produce finalized light-client updates, need the FinalizedCheckpointWitness + the finalized header the checkpoint
 * points too. It's cheaper to send a full BeaconBlockHeader `3*32 + 2*8` than a proof to `state_root` `(3+1)*32`.
 *
 * ```ts
 * FinalizedCheckpointWitness = Container({
 *   witness: Vector[Bytes32, 5],
 *   root: Bytes32,
 *   epoch: Epoch,
 * })
 * ```
 *
 * ### When to store data?
 *
 * Lightclient servers don't really need to support serving data for light-client at all possible roots to have a
 * functional use-case.
 * - For init proofs light-clients will probably use a finalized weak-subjectivity checkpoint
 * - For sync updates, light-clients need any update within a given period
 *
 * Fully tree-backed states are not guaranteed to be available at any time but just after processing a block. Then,
 * the server must pre-compute all data for all blocks until there's certainity of what block becomes a checkpoint
 * and which blocks doesn't.
 *
 * - SyncAggregate -> ParentBlock -> FinalizedCheckpoint -> nextSyncCommittee
 *
 * After importing a new block + postState:
 * - Persist SyncCommitteeWitness, indexed by block root of state's witness, always
 * - Persist currentSyncCommittee, indexed by hashTreeRoot, once (not necessary after the first run)
 * - Persist nextSyncCommittee, indexed by hashTreeRoot, for each period + dependentRoot
 * - Persist FinalizedCheckpointWitness only if checkpoint period = syncAggregate period
 *
 * TODO: Prune strategy:
 * - [Low value] On finalized or in finalized lookup, prune SyncCommittee that's not finalized
 * - [High value] After some time prune un-used FinalizedCheckpointWitness + finalized headers
 * - [High value] After some time prune to-be-checkpoint items that will never become checkpoints
 * - After sync period is over all pending headers are useless
 *
 * !!! BEST = finalized + highest bit count + oldest (less chance of re-org, less writes)
 *
 * Then when light-client requests the best finalized update at period N:
 * - Fetch best finalized SyncAggregateHeader in period N
 * - Fetch FinalizedCheckpointWitness at that header's block root
 * - Fetch SyncCommitteeWitness at that FinalizedCheckpointWitness.header.root
 * - Fetch SyncCommittee at that SyncCommitteeWitness.nextSyncCommitteeRoot
 *
 * When light-client request best non-finalized update at period N:
 * - Fetch best non-finalized SyncAggregateHeader in period N
 * - Fetch SyncCommitteeWitness at that SyncAggregateHeader.header.root
 * - Fetch SyncCommittee at that SyncCommitteeWitness.nextSyncCommitteeRoot
 *
 * ```
 *                       Finalized               Block   Sync
 *                       Checkpoint              Header  Aggreate
 * ----------------------|-----------------------|-------|---------> time
 *                        <---------------------   <----
 *                         finalizes               signs
 * ```
 *
 * ### What's the cost of this data?
 *
 * To estimate the data costs, let's analyze monthly. Yearly may not make sense due to weak subjectivity:
 * - 219145 slots / month
 * - 6848 epochs / month
 * - 27 sync periods / month
 *
 * The byte size of a SyncCommittee (mainnet preset) is fixed to `48 * (512 + 1) = 24624`. So with SyncCommittee only
 * the data cost to store them is `24624 * 27 = 664848` ~ 0.6 MB/m.
 *
 * Storing 4 witness per block costs `219145 * 4 * 32 = 28050560 ~ 28 MB/m`.
 * Storing 4 witness per epoch costs `6848 * 4 * 32 = 876544 ~ 0.9 MB/m`.
 */
export class LightClientServer {
  private readonly db: IBeaconDb;
  private readonly config: ChainForkConfig;
  private readonly metrics: Metrics | null;
  private readonly emitter: ChainEventEmitter;
  private readonly logger: Logger;
  private readonly clock: IClock;
  private readonly signal: AbortSignal;
  private readonly knownSyncCommittee = new MapDef<SyncPeriod, Set<DependentRootHex>>(() => new Set());
  private readonly zeroFinalityByFork = new Map<ForkName, LightClientZeroFinality>();
  private readonly maxCachedSlots: number;
  private storedCurrentSyncCommittee = false;

  /**
   * Collected per block light client data for the non-finalized range. Pruned below finality both on
   * import and in `updateHead`, see `maxCachedSlots` for the bound while finality stalls.
   */
  private readonly blockData = new Map<BlockRooHex, BlockLightClientCache>();
  /** Keep history back to the previous finalized block until its period has been reconciled. */
  private reconciledFinalizedSlot: Slot = 0;
  /** Last cutoff applied to the current contents of `blockData`. */
  private lastPrunedLowSlot: Slot | null = null;
  /**
   * Head reported before its block was collected. Head events fire synchronously during import while
   * collection is deferred, so the head is reconciled once its data arrives.
   */
  private pendingHead: {blockRootHex: BlockRooHex; finalizedCheckpoint: phase0.Checkpoint} | null = null;
  /** Collection and reconciliation share the cache and the database, so they run one at a time */
  private queue: Promise<void> = Promise.resolve();
  private checkpointHeaders = new Map<BlockRooHex, LightClientHeader>();
  private latestHeadUpdate: LightClientOptimisticUpdate | null = null;

  private finalized: LightClientFinalityUpdate | null = null;
  /**
   * Highest values pushed to gossip. Gossip forwarding is monotonic even when the served update
   * regresses, see the [IGNORE] rules in p2p-interface.md.
   */
  private emittedOptimisticSlot: Slot | null = null;
  private emittedFinalitySlot: Slot | null = null;
  private emittedFinalitySupermajority = false;

  /**
   * Highest updates forwarded on gossip, either published by this node or accepted from a peer.
   * Gossip validation ignores updates that are not newer than these, which is a different check
   * than comparing against the locally computed updates above.
   */
  private forwardedFinality: {finalizedSlot: Slot; supermajority: boolean} | null = null;
  private forwardedOptimisticSlot: Slot | null = null;

  constructor(
    private readonly opts: LightClientServerOpts,
    modules: LightClientServerModules
  ) {
    const {config, clock, db, metrics, emitter, logger, signal} = modules;
    this.config = config;
    this.clock = clock;
    this.db = db;
    this.metrics = metrics;
    this.emitter = emitter;
    this.logger = logger;
    this.signal = signal;
    this.maxCachedSlots =
      (opts.maxCachedSyncPeriods ?? DEFAULT_MAX_CACHED_SYNC_PERIODS) *
      EPOCHS_PER_SYNC_COMMITTEE_PERIOD *
      SLOTS_PER_EPOCH;

    if (metrics) {
      metrics.lightclientServer.highestSlot.addCollect(() => {
        if (this.latestHeadUpdate) {
          metrics.lightclientServer.highestSlot.set(
            {item: "latest_head_update"},
            this.latestHeadUpdate.attestedHeader.beacon.slot
          );
        }
        if (this.finalized) {
          metrics.lightclientServer.highestSlot.set(
            {item: "latest_finalized_update"},
            this.finalized.attestedHeader.beacon.slot
          );
        }
      });
    }
  }

  /**
   * Call after importing any post-Altair block, having the postState available in memory for proof
   * generation. Only collects data; what is served is decided by `updateHead`.
   */
  onImportBlock(
    block: BeaconBlock<ForkPostAltair>,
    postState: IBeaconStateViewAltair,
    parentBlockSlot: Slot
  ): Promise<void> {
    if (this.opts.disableLightClientServerCollection) {
      return Promise.resolve();
    }

    let input: CollectedBlockInput;
    try {
      input = this.extractBlockInput(block, postState, parentBlockSlot);
    } catch (e) {
      this.onCollectionError(block.slot, e as Error);
      return Promise.resolve();
    }
    // `block` and `postState` must stay out of the closures below, so that queued collections do not
    // retain them
    return this.enqueue(() => this.collectBlockData(input)).catch((e) => this.onCollectionError(input.slot, e));
  }

  private onCollectionError(slot: Slot, e: Error): void {
    if (!this.signal.aborted) {
      this.logger.error("Error collecting light client data", {slot}, e);
      this.metrics?.lightclientServer.onSyncAggregate.inc({event: "error"});
    }
  }

  /**
   * Read what collection needs from the block and its post state.
   *
   * Sync committees are only read while they may still have to be stored. Reading one that turns
   * out to be stored already is harmless, but not reading one that is needed would lose it, so the
   * conditions here must cover those in `collectBlockData`.
   */
  private extractBlockInput(
    block: BeaconBlock<ForkPostAltair>,
    postState: IBeaconStateViewAltair,
    parentBlockSlot: Slot
  ): CollectedBlockInput {
    const header = blockToLightClientHeader(this.config.getForkName(block.slot), block);
    const needsCurrentSyncCommittee = !this.storedCurrentSyncCommittee;
    const needsNextSyncCommittee =
      needsCurrentSyncCommittee || computeSyncPeriodAtSlot(parentBlockSlot) < computeSyncPeriodAtSlot(block.slot);
    const {epoch, root} = postState.finalizedCheckpoint;

    return {
      header,
      blockRoot: ssz.phase0.BeaconBlockHeader.hashTreeRoot(header.beacon),
      parentRootHex: toRootHex(block.parentRoot),
      slot: block.slot,
      parentBlockSlot,
      syncAggregate: block.body.syncAggregate,
      syncCommitteeWitness: postState.getSyncCommitteesWitness(),
      currentSyncCommittee: needsCurrentSyncCommittee ? postState.currentSyncCommittee : null,
      nextSyncCommittee: needsNextSyncCommittee ? postState.nextSyncCommittee : null,
      finalizedCheckpoint: {epoch, root: root.slice()},
      finalityBranch: postState.getFinalizedRootProof(),
    };
  }

  /**
   * Register light client data for a block that is never imported, such as the genesis block or a
   * checkpoint sync anchor.
   *
   * The first imported block attests to the anchor, so without this its bootstrap is unavailable
   * and no update can be derived for the anchor's period.
   */
  initAnchor(blockRoot: Root, header: LightClientHeader, anchor: LightClientAnchorData): Promise<void> {
    if (this.opts.disableLightClientServerCollection) {
      return Promise.resolve();
    }
    const {syncCommitteeWitness, currentSyncCommittee, nextSyncCommittee, finalizedCheckpoint, finalityBranch} = anchor;

    return this.enqueue(async () => {
      await Promise.all([
        this.storeSyncCommittee(currentSyncCommittee, syncCommitteeWitness.currentSyncCommitteeRoot),
        this.storeSyncCommittee(nextSyncCommittee, syncCommitteeWitness.nextSyncCommitteeRoot),
      ]);
      await this.db.syncCommitteeWitness.put(blockRoot, syncCommitteeWitness);
      await this.db.checkpointHeader.put(blockRoot, header);

      const anchorSlot = header.beacon.slot;
      this.blockData.set(toRootHex(blockRoot), {
        attestedHeader: header,
        blockRoot,
        parentRootHex: toRootHex(header.beacon.parentRoot),
        nextSyncCommitteeRoot: syncCommitteeWitness.nextSyncCommitteeRoot,
        nextSyncCommitteeBranch: getNextSyncCommitteeBranch(syncCommitteeWitness),
        syncAggregate: ssz.altair.SyncAggregate.defaultValue(),
        signatureSlot: anchorSlot,
        bestUpdateRoot: null,
        bestUpdateSummary: null,
        latestSignatureSlot: 0,
        finalizedCheckpoint,
        finalityBranch,
        // Same rule as for imported blocks: only an anchor that opens its period has collected the whole
        // period so far. One partway through a period, as on a restart, does not know the earlier blocks
        hasCompleteHistory:
          anchorSlot ===
          computeStartSlotAtEpoch(computeSyncPeriodAtSlot(anchorSlot) * EPOCHS_PER_SYNC_COMMITTEE_PERIOD),
      });
      // A block at or above the last cutoff can only add references, so the previous prune still holds
      if (this.lastPrunedLowSlot !== null && anchorSlot < this.lastPrunedLowSlot) {
        this.lastPrunedLowSlot = null;
      }
      this.storedCurrentSyncCommittee = true;
    });
  }

  /**
   * API ROUTE to get `currentSyncCommittee` and `nextSyncCommittee` from a trusted state root
   */
  async getBootstrap(blockRoot: Uint8Array): Promise<LightClientBootstrap> {
    const syncCommitteeWitness = await this.db.syncCommitteeWitness.get(blockRoot);
    if (!syncCommitteeWitness) {
      throw new LightClientServerError(
        {code: LightClientServerErrorCode.RESOURCE_UNAVAILABLE},
        `syncCommitteeWitness not available ${toRootHex(blockRoot)}`
      );
    }

    const [currentSyncCommittee, nextSyncCommittee] = await Promise.all([
      this.db.syncCommittee.get(syncCommitteeWitness.currentSyncCommitteeRoot),
      this.db.syncCommittee.get(syncCommitteeWitness.nextSyncCommitteeRoot),
    ]);
    if (!currentSyncCommittee) {
      throw new LightClientServerError(
        {code: LightClientServerErrorCode.RESOURCE_UNAVAILABLE},
        "currentSyncCommittee not available"
      );
    }
    if (!nextSyncCommittee) {
      throw new LightClientServerError(
        {code: LightClientServerErrorCode.RESOURCE_UNAVAILABLE},
        "nextSyncCommittee not available"
      );
    }

    const header = await this.db.checkpointHeader.get(blockRoot);
    if (!header) {
      throw new LightClientServerError({code: LightClientServerErrorCode.RESOURCE_UNAVAILABLE}, "header not available");
    }

    return {
      header,
      currentSyncCommittee,
      currentSyncCommitteeBranch: getCurrentSyncCommitteeBranch(syncCommitteeWitness),
    };
  }

  /**
   * API ROUTE to get the best available update for `period` to transition to the next sync committee.
   * Criteria for best in priority order:
   * - Is finalized
   * - Has the most bits
   * - Signed header at the oldest slot
   */
  async getUpdate(period: number): Promise<LightClientUpdate> {
    // Signature data
    const update = await this.db.bestLightClientUpdate.get(period);
    if (!update) {
      throw new LightClientServerError(
        {code: LightClientServerErrorCode.RESOURCE_UNAVAILABLE},
        `No partialUpdate available for period ${period}`
      );
    }
    return update;
  }

  /**
   * API ROUTE to get the sync committee hash from the best available update for `period`.
   */
  async getCommitteeRoot(period: number): Promise<Uint8Array> {
    const {attestedHeader} = await this.getUpdate(period);
    const blockRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(attestedHeader.beacon);

    const syncCommitteeWitness = await this.db.syncCommitteeWitness.get(blockRoot);
    if (!syncCommitteeWitness) {
      throw new LightClientServerError(
        {code: LightClientServerErrorCode.RESOURCE_UNAVAILABLE},
        `syncCommitteeWitness not available ${toRootHex(blockRoot)} period ${period}`
      );
    }

    return syncCommitteeWitness.currentSyncCommitteeRoot;
  }

  /**
   * API ROUTE to poll LightclientHeaderUpdate.
   * Clients should use the SSE type `light_client_optimistic_update` if available
   */
  getOptimisticUpdate(): LightClientOptimisticUpdate | null {
    return this.latestHeadUpdate;
  }

  getFinalityUpdate(): LightClientFinalityUpdate | null {
    return this.finalized;
  }

  /**
   * Returns true if `update` is newer than all finality updates forwarded on gossip: its finalized slot is
   * greater, or equal with supermajority sync committee participation while the forwarded one had none
   */
  isFinalityUpdateNewerThanForwarded(update: LightClientFinalityUpdate): boolean {
    if (this.forwardedFinality === null) return true;
    const finalizedSlot = update.finalizedHeader.beacon.slot;
    if (finalizedSlot !== this.forwardedFinality.finalizedSlot) {
      return finalizedSlot > this.forwardedFinality.finalizedSlot;
    }
    return !this.forwardedFinality.supermajority && hasSupermajority(update.syncAggregate);
  }

  onFinalityUpdateForwarded(update: LightClientFinalityUpdate): void {
    const finalizedSlot = update.finalizedHeader.beacon.slot;
    const supermajority = hasSupermajority(update.syncAggregate);
    if (this.forwardedFinality === null || finalizedSlot > this.forwardedFinality.finalizedSlot) {
      this.forwardedFinality = {finalizedSlot, supermajority};
    } else if (finalizedSlot === this.forwardedFinality.finalizedSlot && supermajority) {
      this.forwardedFinality.supermajority = true;
    }
  }

  /**
   * Returns true if `update` is newer than all optimistic updates forwarded on gossip: its attested slot is greater
   */
  isOptimisticUpdateNewerThanForwarded(update: LightClientOptimisticUpdate): boolean {
    return this.forwardedOptimisticSlot === null || update.attestedHeader.beacon.slot > this.forwardedOptimisticSlot;
  }

  onOptimisticUpdateForwarded(update: LightClientOptimisticUpdate): void {
    const attestedSlot = update.attestedHeader.beacon.slot;
    if (this.forwardedOptimisticSlot === null || attestedSlot > this.forwardedOptimisticSlot) {
      this.forwardedOptimisticSlot = attestedSlot;
    }
  }

  /**
   * With forkchoice data compute which block roots will never become checkpoints and prune them.
   */
  async pruneNonCheckpointData(nonCheckpointBlockRoots: Uint8Array[]): Promise<void> {
    // TODO: Batch delete with native leveldb batching not just Promise.all()
    await Promise.all([
      this.db.syncCommitteeWitness.batchDelete(nonCheckpointBlockRoots),
      this.db.checkpointHeader.batchDelete(nonCheckpointBlockRoots),
    ]);
  }

  /**
   * Collect light client data for an imported block.
   *
   * Runs for every imported block, independent of the block becoming head. Which data is actually
   * served is decided in `updateHead`, since only canonical data may be served.
   */
  private async collectBlockData(input: CollectedBlockInput): Promise<void> {
    this.metrics?.lightclientServer.onSyncAggregate.inc({event: "processed"});

    const {header, blockRoot, parentRootHex, slot: blockSlot, syncCommitteeWitness} = input;
    const blockRootHex = toRootHex(blockRoot);

    // Only store current sync committee once per run
    if (!this.storedCurrentSyncCommittee) {
      if (!input.currentSyncCommittee || !input.nextSyncCommittee) {
        throw Error("Expected sync committees to be read before the current one is stored");
      }
      await Promise.all([
        this.storeSyncCommittee(input.currentSyncCommittee, syncCommitteeWitness.currentSyncCommitteeRoot),
        this.storeSyncCommittee(input.nextSyncCommittee, syncCommitteeWitness.nextSyncCommitteeRoot),
      ]);
      this.storedCurrentSyncCommittee = true;
      this.logger.debug("Stored currentSyncCommittee", {slot: blockSlot});
    }

    // Only store next sync committee once per dependent root
    const parentBlockPeriod = computeSyncPeriodAtSlot(input.parentBlockSlot);
    const period = computeSyncPeriodAtSlot(blockSlot);
    if (parentBlockPeriod < period) {
      // If the parentBlock is in a previous epoch it must be the dependentRoot of this epoch transition
      const dependentRoot = parentRootHex;
      const periodDependentRoots = this.knownSyncCommittee.getOrDefault(period);
      if (!periodDependentRoots.has(dependentRoot)) {
        if (!input.nextSyncCommittee) {
          throw Error("Expected the next sync committee to be read at a period boundary");
        }
        periodDependentRoots.add(dependentRoot);
        await this.storeSyncCommittee(input.nextSyncCommittee, syncCommitteeWitness.nextSyncCommitteeRoot);
        this.logger.debug("Stored nextSyncCommittee", {period, slot: blockSlot, dependentRoot});
      }
    }

    // Ensure referenced syncCommittee are persisted before persiting this one
    await this.db.syncCommitteeWitness.put(blockRoot, syncCommitteeWitness);

    // Store header in case it is referenced latter by a future finalized checkpoint
    await this.db.checkpointHeader.put(blockRoot, header);

    const parentData = this.blockData.get(parentRootHex);
    const candidate = this.createCandidateUpdate(blockSlot, input.syncAggregate, period, parentData);

    let bestUpdateRoot: BlockRooHex | null = candidate.inheritedRoot;
    let bestUpdateSummary: LightClientUpdateSummary | null = candidate.inheritedSummary;
    // Rank by the update that would actually be served, since finality depends on what is available
    // locally. Ranking only needs the summary, so the sync committee is not read.
    const built =
      candidate.isEligible && parentData
        ? await this.buildUpdateSummary(input.syncAggregate, blockSlot, parentData)
        : null;
    if (built && (bestUpdateSummary === null || isBetterUpdate(built, bestUpdateSummary))) {
      bestUpdateRoot = blockRootHex;
      bestUpdateSummary = built;
    } else if (built) {
      this.metrics?.lightclientServer.updateNotBetter.inc();
    }

    this.blockData.set(blockRootHex, {
      attestedHeader: header,
      blockRoot,
      parentRootHex,
      nextSyncCommitteeRoot: syncCommitteeWitness.nextSyncCommitteeRoot,
      nextSyncCommitteeBranch: getNextSyncCommitteeBranch(syncCommitteeWitness),
      syncAggregate: input.syncAggregate,
      signatureSlot: blockSlot,
      bestUpdateRoot,
      bestUpdateSummary,
      latestSignatureSlot: candidate.latestSignatureSlot,
      finalizedCheckpoint: input.finalizedCheckpoint,
      finalityBranch: input.finalityBranch,
      // A period's best update only depends on blocks of that period, so the first block of a period
      // starts a complete history even when its parent was never collected
      hasCompleteHistory: parentBlockPeriod < period || (parentData?.hasCompleteHistory ?? false),
    });
    // A block at or above the last cutoff can only add references, so the previous prune still holds
    if (this.lastPrunedLowSlot !== null && blockSlot < this.lastPrunedLowSlot) {
      this.lastPrunedLowSlot = null;
    }

    if (this.pendingHead?.blockRootHex === blockRootHex) {
      const {finalizedCheckpoint: pendingFinalizedCheckpoint} = this.pendingHead;
      await this.reconcileHead(blockRoot, pendingFinalizedCheckpoint);
    } else {
      this.pruneBlockData(Math.max(this.reconciledFinalizedSlot, blockSlot - this.maxCachedSlots));
    }
  }

  /**
   * Whether the `sync_aggregate` of `block` may yield an update, and what it inherits from its parent.
   *
   * The aggregate is ignored when the sync committee did not reach `MIN_SYNC_COMMITTEE_PARTICIPANTS`
   * or when `attested_header` falls in a different period. A period's best update is not inherited
   * across periods.
   */
  private createCandidateUpdate(
    blockSlot: Slot,
    syncAggregate: altair.SyncAggregate,
    period: SyncPeriod,
    parentData: BlockLightClientCache | undefined
  ): {
    isEligible: boolean;
    inheritedRoot: BlockRooHex | null;
    inheritedSummary: LightClientUpdateSummary | null;
    latestSignatureSlot: Slot;
  } {
    if (!parentData) {
      return {isEligible: false, inheritedRoot: null, inheritedSummary: null, latestSignatureSlot: 0};
    }

    const attestedPeriod = computeSyncPeriodAtSlot(parentData.attestedHeader.beacon.slot);
    const activeParticipants = sumBits(syncAggregate.syncCommitteeBits);
    const samePeriod = attestedPeriod === period;
    const hasParticipation = activeParticipants >= MIN_SYNC_COMMITTEE_PARTICIPANTS;

    return {
      isEligible: samePeriod && hasParticipation,
      inheritedRoot: samePeriod ? parentData.bestUpdateRoot : null,
      inheritedSummary: samePeriod ? parentData.bestUpdateSummary : null,
      latestSignatureSlot: hasParticipation ? blockSlot : parentData.latestSignatureSlot,
    };
  }

  /**
   * Finality of an update attesting to `attestedData`, shared by every update built here so that best,
   * finality and optimistic updates agree. Finality is indicated whenever it can be proven:
   * - the finalized checkpoint is genesis: the branch alone proves that `finalized_root` is zero, so
   *   the header stays empty
   * - the finalized header is available locally: both the header and the branch are served
   * - otherwise neither is served, and `hasFinality` is false
   */
  private async resolveFinality(
    attestedData: BlockLightClientCache
  ): Promise<{finalizedHeader: LightClientHeader; finalityBranch: Uint8Array[]; hasFinality: boolean}> {
    const attestedSlot = attestedData.attestedHeader.beacon.slot;
    const attestedFork = this.config.getForkName(attestedSlot);
    const zeroFinality = this.getZeroFinality(attestedFork, attestedSlot);
    const {finalizedCheckpoint, finalityBranch} = attestedData;

    if (finalizedCheckpoint.epoch === GENESIS_EPOCH) {
      return {finalizedHeader: zeroFinality.finalizedHeader, finalityBranch, hasFinality: true};
    }

    let finalizedHeader = await this.getFinalizedHeader(finalizedCheckpoint.root);
    if (!finalizedHeader) {
      return {...zeroFinality, hasFinality: false};
    }
    // Fork of LightClientUpdate is based off on attested header's fork
    if (this.config.getForkName(finalizedHeader.beacon.slot) !== attestedFork) {
      finalizedHeader = upgradeLightClientHeader(this.config, attestedFork, finalizedHeader);
    }
    return {finalizedHeader, finalityBranch, hasFinality: true};
  }

  /**
   * Build the summary of the update for `syncAggregate` attesting to `attestedData`, without
   * reading the next sync committee.
   */
  private async buildUpdateSummary(
    syncAggregate: altair.SyncAggregate,
    signatureSlot: Slot,
    attestedData: BlockLightClientCache
  ): Promise<LightClientUpdateSummary> {
    const {finalizedHeader, finalityBranch} = await this.resolveFinality(attestedData);

    return toLightClientUpdateSummary({
      syncAggregate,
      signatureSlot,
      attestedHeader: attestedData.attestedHeader,
      nextSyncCommitteeBranch: attestedData.nextSyncCommitteeBranch,
      finalizedHeader,
      finalityBranch,
    });
  }

  /**
   * Build the full update for `syncAggregate` attesting to `attestedData`.
   *
   * Returns `null` if the referenced sync committee is not available locally.
   */
  private async buildUpdate(
    syncAggregate: altair.SyncAggregate,
    signatureSlot: Slot,
    attestedData: BlockLightClientCache
  ): Promise<{update: LightClientUpdate; summary: LightClientUpdateSummary; hasFinality: boolean} | null> {
    const {nextSyncCommitteeRoot, nextSyncCommitteeBranch} = attestedData;
    const nextSyncCommittee = await this.db.syncCommittee.get(nextSyncCommitteeRoot);
    if (!nextSyncCommittee) {
      this.logger.debug("nextSyncCommittee not available", {root: toRootHex(attestedData.blockRoot)});
      return null;
    }
    const {finalizedHeader, finalityBranch, hasFinality} = await this.resolveFinality(attestedData);

    const update = {
      attestedHeader: attestedData.attestedHeader,
      nextSyncCommittee,
      nextSyncCommitteeBranch,
      finalizedHeader,
      finalityBranch,
      syncAggregate,
      signatureSlot,
    } as LightClientUpdate;

    return {
      update,
      summary: toLightClientUpdateSummary(update),
      hasFinality,
    };
  }

  /**
   * Reconcile served light client data with the canonical chain selected by fork choice.
   *
   * Must be called whenever the head changes. Data derived from orphaned blocks is replaced or
   * removed, and the latest finality / optimistic updates are recomputed from the new head.
   */
  updateHead(headBlockRoot: Root, finalizedCheckpoint: phase0.Checkpoint): Promise<void> {
    if (this.opts.disableLightClientServerCollection) {
      return Promise.resolve();
    }
    return this.enqueue(() => this.reconcileHead(headBlockRoot, finalizedCheckpoint));
  }

  private async reconcileHead(headBlockRoot: Root, finalizedCheckpoint: phase0.Checkpoint): Promise<void> {
    const headBlockRootHex = toRootHex(headBlockRoot);
    const headData = this.blockData.get(headBlockRootHex);

    if (!headData) {
      this.pendingHead = {blockRootHex: headBlockRootHex, finalizedCheckpoint};
      return;
    }
    this.pendingHead = null;

    // A checkpoint root is the block root at the epoch start slot, which is the last block at or
    // before it, so the finalized block can sit below the epoch start when that slot is empty.
    const finalizedSlot =
      this.blockData.get(toRootHex(finalizedCheckpoint.root))?.attestedHeader.beacon.slot ??
      computeStartSlotAtEpoch(finalizedCheckpoint.epoch);
    const tailSlot = headData.attestedHeader.beacon.slot - this.maxCachedSlots;

    // A single head change can reorg a period and finalize past it. Reconcile against the previous
    // finality before discarding that period's history.
    try {
      await this.reconcileBestUpdates(headData, Math.max(this.reconciledFinalizedSlot, tailSlot));
      this.reconciledFinalizedSlot = Math.max(this.reconciledFinalizedSlot, finalizedSlot);
    } finally {
      this.pruneBlockData(Math.max(this.reconciledFinalizedSlot, tailSlot));
    }

    await this.updateLatestOnHead(headData, finalizedSlot);
  }

  private async reconcileBestUpdates(headData: BlockLightClientCache, lowSlot: Slot): Promise<void> {
    const lowPeriod = computeSyncPeriodAtSlot(lowSlot);
    const headPeriod = computeSyncPeriodAtSlot(headData.attestedHeader.beacon.slot);

    // Walk down from the head period as the spec helper does, so that a branch cached only partway
    // back still reconciles the newer periods, and the older ones it cannot reach are left untouched
    let ancestor: BlockLightClientCache | null = headData;
    for (let period = headPeriod; period >= lowPeriod; period--) {
      const periodEndSlot = computeStartSlotAtEpoch((period + 1) * EPOCHS_PER_SYNC_COMMITTEE_PERIOD) - 1;
      ancestor = this.getAncestorAtSlot(ancestor, periodEndSlot);
      if (!ancestor || ancestor.attestedHeader.beacon.slot < lowSlot) {
        break;
      }
      const stored = await this.db.bestLightClientUpdate.get(period);
      const storedSummary = stored ? toLightClientUpdateSummary(stored) : null;

      // The walk only reaches a block of an earlier period through cached parents, so no block of
      // this branch is in `period` and it has no update. This intentionally departs from the spec
      // helper, which would store the earlier period's best here: `LightClientUpdatesByRange`
      // assigns updates to the period of their attested header. The proof of emptiness is the walk
      // itself, so it does not depend on `hasCompleteHistory`, which describes the earlier period.
      // The ancestor is kept for the periods below.
      if (computeSyncPeriodAtSlot(ancestor.attestedHeader.beacon.slot) < period) {
        if (stored) {
          await this.db.bestLightClientUpdate.delete(period);
        }
        continue;
      }

      if (ancestor.bestUpdateRoot === null) {
        if (stored && ancestor.hasCompleteHistory) {
          await this.db.bestLightClientUpdate.delete(period);
        }
        continue;
      }
      const bestData = this.blockData.get(ancestor.bestUpdateRoot);
      const attestedData = bestData && this.blockData.get(bestData.parentRootHex);
      if (!bestData || !attestedData) {
        continue;
      }
      if (stored && isSameServedUpdate(stored, bestData, attestedData)) {
        continue;
      }

      const update = await this.buildUpdate(bestData.syncAggregate, bestData.signatureSlot, attestedData);
      if (!update) {
        continue;
      }
      // A partial history may miss the actual best update, so it can only improve what is served.
      if (!ancestor.hasCompleteHistory && storedSummary && !isBetterUpdate(update.summary, storedSummary)) {
        this.metrics?.lightclientServer.updateNotBetter.inc();
        continue;
      }
      await this.db.bestLightClientUpdate.put(period, update.update);

      // Count total persisted updates per type. DB metrics don't diff between each type.
      // The frequency of finalized vs non-finalized is critical to debug if finalizedHeader is not available
      const isFinalized = update.summary.isFinalityUpdate;
      this.metrics?.lightclientServer.onSyncAggregate.inc({
        event: isFinalized ? "store_finalized_update" : "store_nonfinalized_update",
      });
      this.metrics?.lightclientServer.highestSlot.set(
        {item: isFinalized ? "best_finalized_update" : "best_nonfinalized_update"},
        update.update.attestedHeader.beacon.slot
      );
    }
  }

  /**
   * Recompute the latest finality / optimistic updates from the canonical chain ending at `headData`.
   */
  private async updateLatestOnHead(headData: BlockLightClientCache, finalizedSlot: Slot): Promise<void> {
    const signatureSlot = headData.latestSignatureSlot;
    // Nothing above finality was signed by enough participants on this branch
    if (signatureSlot <= finalizedSlot) {
      this.latestHeadUpdate = null;
      this.finalized = null;
      return;
    }

    const signatureData = this.getAncestorAtSlot(headData, signatureSlot);
    const attestedData =
      signatureData?.attestedHeader.beacon.slot === signatureSlot
        ? this.blockData.get(signatureData.parentRootHex)
        : undefined;
    // The update cannot be derived on this branch, whether it is below finality or no longer cached,
    // so nothing from a previous branch may stay served
    if (!signatureData || !attestedData || attestedData.attestedHeader.beacon.slot < finalizedSlot) {
      this.latestHeadUpdate = null;
      this.finalized = null;
      return;
    }

    // Neither update carries the next sync committee, so they do not need the witness or the committee
    const {attestedHeader} = attestedData;
    const {syncAggregate} = signatureData;
    const attestedFork = this.config.getForkName(attestedHeader.beacon.slot);
    const {finalizedHeader, finalityBranch, hasFinality} = await this.resolveFinality(attestedData);

    this.latestHeadUpdate = {attestedHeader, syncAggregate, signatureSlot};
    this.finalized = hasFinality
      ? {attestedHeader, finalizedHeader, finalityBranch, syncAggregate, signatureSlot}
      : null;

    // Check if node is syncing / too far behind to avoid emitting stale light client updates
    const isStaleLightClientUpdate = this.clock.currentSlot - signatureSlot > SLOTS_PER_EPOCH;
    if (isStaleLightClientUpdate) {
      this.metrics?.lightclientServer.staleLightClientUpdates.inc();
      return;
    }
    // Push rules, see full-node.md: the optimistic update is only pushed for a new attested header,
    // the finality update for a new finalized header or for supermajority on the same one
    if (this.emittedOptimisticSlot === null || attestedHeader.beacon.slot > this.emittedOptimisticSlot) {
      this.emittedOptimisticSlot = attestedHeader.beacon.slot;
      this.emitter.emit(routes.events.EventType.lightClientOptimisticUpdate, {
        version: attestedFork,
        data: this.latestHeadUpdate,
      });
    }
    if (this.finalized) {
      const hasSupermajority = sumBits(syncAggregate.syncCommitteeBits) * 3 >= SYNC_COMMITTEE_SIZE * 2;
      if (
        this.emittedFinalitySlot === null ||
        finalizedHeader.beacon.slot > this.emittedFinalitySlot ||
        (finalizedHeader.beacon.slot === this.emittedFinalitySlot &&
          hasSupermajority &&
          !this.emittedFinalitySupermajority)
      ) {
        this.emittedFinalitySlot = finalizedHeader.beacon.slot;
        this.emittedFinalitySupermajority = hasSupermajority;
        this.emitter.emit(routes.events.EventType.lightClientFinalityUpdate, {
          version: attestedFork,
          data: this.finalized,
        });
      }
    }
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => {});
    return next;
  }

  /**
   * Walk the canonical chain from `blockData` back to `slot`.
   *
   * Only blocks collected in `blockData` can be walked, which covers the non-finalized range.
   */
  private getAncestorAtSlot(blockData: BlockLightClientCache, slot: Slot): BlockLightClientCache | null {
    let current: BlockLightClientCache | undefined = blockData;
    while (current && current.attestedHeader.beacon.slot > slot) {
      current = this.blockData.get(current.parentRootHex);
    }
    return current ?? null;
  }

  /**
   * Drop collected data below the lower bound set by finality and by `maxCachedSlots`.
   *
   * A block referenced as `bestUpdateRoot` by a surviving block is kept, along with its attested
   * parent, even below the bound: a period's best update can be signed before finality and is still
   * served while its descendants are cached.
   */
  private pruneBlockData(lowSlot: Slot): void {
    if (lowSlot === this.lastPrunedLowSlot) {
      return;
    }
    this.lastPrunedLowSlot = lowSlot;

    const referenced = new Set<BlockRooHex>();
    for (const data of this.blockData.values()) {
      if (data.attestedHeader.beacon.slot < lowSlot || data.bestUpdateRoot === null) {
        continue;
      }
      referenced.add(data.bestUpdateRoot);
      const bestData = this.blockData.get(data.bestUpdateRoot);
      if (bestData) {
        referenced.add(bestData.parentRootHex);
      }
    }

    for (const [rootHex, data] of this.blockData) {
      if (data.attestedHeader.beacon.slot < lowSlot && !referenced.has(rootHex)) {
        this.blockData.delete(rootHex);
      }
    }
  }

  private getZeroFinality(attestedFork: ForkName, attestedSlot: Slot): LightClientZeroFinality {
    let zeroFinality = this.zeroFinalityByFork.get(attestedFork);
    if (!zeroFinality) {
      const zero = this.config.getPostAltairForkTypes(attestedSlot).LightClientUpdate.defaultValue();
      zeroFinality = {finalityBranch: zero.finalityBranch, finalizedHeader: zero.finalizedHeader};
      this.zeroFinalityByFork.set(attestedFork, zeroFinality);
    }
    return zeroFinality;
  }

  private async storeSyncCommittee(syncCommittee: altair.SyncCommittee, syncCommitteeRoot: Uint8Array): Promise<void> {
    const isKnown = await this.db.syncCommittee.has(syncCommitteeRoot);
    if (!isKnown) {
      await this.db.syncCommittee.putBinary(syncCommitteeRoot, ssz.altair.SyncCommittee.serialize(syncCommittee));
    }
  }

  /**
   * Get finalized header from db. Keeps a small in-memory cache to speed up most of the lookups
   */
  private async getFinalizedHeader(finalizedBlockRoot: Uint8Array): Promise<LightClientHeader | null> {
    const finalizedBlockRootHex = toRootHex(finalizedBlockRoot);
    const cachedFinalizedHeader = this.checkpointHeaders.get(finalizedBlockRootHex);
    if (cachedFinalizedHeader) {
      return cachedFinalizedHeader;
    }

    const finalizedHeader = await this.db.checkpointHeader.get(finalizedBlockRoot);
    if (!finalizedHeader) {
      // finalityHeader is not available during sync, since started after the finalized checkpoint.
      // See https://github.com/ChainSafe/lodestar/issues/3495
      // To prevent excesive logging this condition is not considered an error, but the lightclient updater
      // will just create a non-finalized update.
      this.logger.debug("finalizedHeader not available", {root: finalizedBlockRootHex});
      return null;
    }

    this.checkpointHeaders.set(finalizedBlockRootHex, finalizedHeader);
    pruneSetToMax(this.checkpointHeaders, MAX_CACHED_FINALIZED_HEADERS);

    return finalizedHeader;
  }
}

/**
 * Whether `stored` is the update built from the sync aggregate of `signatureData` attesting to
 * `attestedData`.
 *
 * Summaries cannot identify an update: two branches can produce identical ones while only one is
 * canonical, and `is_better_update` cannot be used here since it prefers higher participation.
 */
function isSameServedUpdate(
  stored: LightClientUpdate,
  signatureData: BlockLightClientCache,
  attestedData: BlockLightClientCache
): boolean {
  return (
    stored.signatureSlot === signatureData.signatureSlot &&
    ssz.phase0.BeaconBlockHeader.equals(stored.attestedHeader.beacon, attestedData.attestedHeader.beacon) &&
    // The stored update has no signing block root, so sibling signing blocks at the same slot with the
    // same parent are only told apart by their aggregate
    ssz.altair.SyncAggregate.equals(stored.syncAggregate, signatureData.syncAggregate)
  );
}

export function sumBits(bits: BitArray): number {
  return bits.getTrueBitIndexes().length;
}

/** Supermajority (> 2/3) sync committee participation */
function hasSupermajority(syncAggregate: altair.SyncAggregate): boolean {
  return sumBits(syncAggregate.syncCommitteeBits) * 3 > SYNC_COMMITTEE_SIZE * 2;
}

export function blockToLightClientHeader(fork: ForkName, block: BeaconBlock<ForkPostAltair>): LightClientHeader {
  const beacon: phase0.BeaconBlockHeader = {
    slot: block.slot,
    proposerIndex: block.proposerIndex,
    parentRoot: block.parentRoot,
    stateRoot: block.stateRoot,
    bodyRoot: (ssz[fork].BeaconBlockBody as SSZTypesFor<ForkPostAltair, "BeaconBlockBody">).hashTreeRoot(block.body),
  };

  if (isForkPostGloas(fork)) {
    const blockBody = block.body as BeaconBlockBody<ForkPostGloas>;
    return {
      beacon,
      executionBlockHash: blockBody.signedExecutionPayloadBid.message.parentBlockHash,
      executionBranch: getBlockBodyExecutionBlockHashProof(fork, blockBody),
    };
  }

  if (ForkSeq[fork] >= ForkSeq.capella) {
    const blockBody = block.body as BeaconBlockBody<ForkPostBellatrix & ForkPreGloas>;
    const execution = executionPayloadToPayloadHeader(ForkSeq[fork], blockBody.executionPayload);
    return {
      beacon,
      execution,
      executionBranch: getBlockBodyExecutionHeaderProof(fork as ForkPostBellatrix, blockBody),
    } as LightClientHeader;
  }

  return {beacon};
}
