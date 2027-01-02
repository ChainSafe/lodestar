import {CheckpointWithHex} from "@lodestar/fork-choice";
import {LoggerNode} from "@lodestar/logger/node";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {Epoch, Slot} from "@lodestar/types";
import {Checkpoint} from "@lodestar/types/phase0";
import {callFnWhenAwait} from "@lodestar/utils";
import {IBeaconDb} from "../../db/index.js";
import {Metrics} from "../../metrics/metrics.js";
import {callInNextEventLoop} from "../../util/eventLoop.js";
import {isOptimisticBlock} from "../../util/forkChoice.js";
import {JobItemQueue, isQueueErrorAborted} from "../../util/queue/index.js";
import {ChainEvent} from "../emitter.js";
import {PersistForkChoiceReason} from "../forkChoice/persistForkChoice.js";
import {IBeaconChain} from "../interface.js";
import {CATCH_UP_PERSIST_FORK_CHOICE_EVERY_EPOCHS, PROCESS_FINALIZED_CHECKPOINT_QUEUE_LENGTH} from "./constants.js";
import {HistoricalStateRegen} from "./historicalState/historicalStateRegen.js";
import {ArchiveMode, ArchiveStoreOpts, StateArchiveStrategy} from "./interface.js";
import {FrequencyStateArchiveStrategy} from "./strategies/frequencyStateArchiveStrategy.js";
import {UnknownHotEntries, archiveBlocks, deleteOrphanedBlocks, sweepUnknownHotBlocks} from "./utils/archiveBlocks.js";
import {MAX_PRUNE_BLOCK_SLOTS_PER_RUN, pruneHistory} from "./utils/pruneHistory.js";

type ArchiveStoreModules = {
  chain: IBeaconChain;
  db: IBeaconDb;
  logger: LoggerNode;
  metrics: Metrics | null;
};

type ArchiveStoreInitOpts = ArchiveStoreOpts & {
  dbName: string;
  dataColumnDir: string;
  anchorState: {finalizedCheckpoint: Checkpoint};
};

export enum ArchiveStoreTask {
  ArchiveBlocks = "archive_blocks",
  PruneHistory = "prune_history",
  OnFinalizedCheckpoint = "on_finalized_checkpoint",
  MaybeArchiveState = "maybe_archive_state",
  ForkchoicePrune = "forkchoice_prune",
  PersistForkChoice = "persist_fork_choice",
  DeleteOrphanedBlocks = "delete_orphaned_blocks",
  SweepUnknownHotBlocks = "sweep_unknown_hot_blocks",
}

/**
 * Used for running tasks that depends on some events or are executed
 * periodically.
 */
export class ArchiveStore {
  private archiveMode: ArchiveMode;
  private jobQueue: JobItemQueue<[CheckpointWithHex], void>;

  private archiveDataEpochs?: number;
  // Finalized state writes are monotonic; reset on restart to include the newly persisted anchor.
  private statePruneFromSlot: Slot = 0;
  private lastPersistForkChoiceEpoch: Epoch | null = null;
  private readonly statesArchiverStrategy: StateArchiveStrategy;
  private readonly chain: IBeaconChain;
  private readonly db: IBeaconDb;
  private readonly logger: LoggerNode;
  private readonly metrics: Metrics | null;
  private readonly opts: ArchiveStoreInitOpts;
  private readonly signal: AbortSignal;

  private historicalStateRegen?: HistoricalStateRegen;
  private readonly unknownHotEntries: UnknownHotEntries = {
    blocks: new Map(),
    payloadEnvelopes: new Map(),
    keptPayloadEnvelopes: new Set(),
  };

  constructor(modules: ArchiveStoreModules, opts: ArchiveStoreInitOpts, signal: AbortSignal) {
    this.chain = modules.chain;
    this.db = modules.db;
    this.logger = modules.logger;
    this.metrics = modules.metrics;
    this.opts = opts;
    this.signal = signal;
    this.archiveMode = opts.archiveMode;
    this.archiveDataEpochs = opts.archiveDataEpochs;

    this.jobQueue = new JobItemQueue<[CheckpointWithHex], void>(this.processFinalizedCheckpoint, {
      maxLength: PROCESS_FINALIZED_CHECKPOINT_QUEUE_LENGTH,
      signal,
    });

    if (opts.archiveMode === ArchiveMode.Frequency) {
      this.statesArchiverStrategy = new FrequencyStateArchiveStrategy(
        this.chain.regen,
        this.db,
        this.logger,
        opts,
        this.chain.bufferPool
      );
    } else {
      throw new Error(`State archive strategy "${opts.archiveMode}" currently not supported.`);
    }
  }

  /**
   * Prepares the archive and starts processing checkpoints. Finality reached before is not processed, the caller
   * announces it again.
   */
  async init(): Promise<void> {
    if (this.opts.pruneHistory) {
      this.logger.info("Pruning historical data");
      const {stateCutoffSlot} = await callFnWhenAwait(
        pruneHistory(
          this.chain.config,
          this.db,
          this.logger,
          this.metrics,
          this.opts.anchorState.finalizedCheckpoint.epoch,
          this.chain.clock.currentEpoch,
          this.statePruneFromSlot,
          this.advanceEarliestAvailableSlot,
          MAX_PRUNE_BLOCK_SLOTS_PER_RUN
        ),
        () => this.logger.info("Still pruning historical data, please wait..."),
        30_000,
        this.signal
      );
      this.statePruneFromSlot = stateCutoffSlot;
    }

    if (this.opts.serveHistoricalState) {
      this.historicalStateRegen = await HistoricalStateRegen.init({
        opts: {
          genesisTime: this.chain.clock.genesisTime,
          dbLocation: this.opts.dbName,
          dataColumnDir: this.opts.dataColumnDir,
          nativeStateTransition: this.opts.nativeStateTransition ?? false,
        },
        config: this.chain.config,
        metrics: this.metrics,
        logger: this.logger,
        signal: this.signal,
      });
    }

    if (!this.opts.disableArchiveOnCheckpoint) {
      this.chain.emitter.on(ChainEvent.forkChoiceFinalized, this.onFinalizedCheckpoint);
      this.chain.emitter.on(ChainEvent.checkpoint, this.onCheckpoint);

      this.signal.addEventListener(
        "abort",
        () => {
          this.chain.emitter.off(ChainEvent.forkChoiceFinalized, this.onFinalizedCheckpoint);
          this.chain.emitter.off(ChainEvent.checkpoint, this.onCheckpoint);
        },
        {once: true}
      );
    }
  }

  /**
   * The CLI owns the initial value; this only advances it during pruneHistory.
   * Persisted before any deletion so a crash mid-prune never leaves the floor below deleted data.
   */
  private advanceEarliestAvailableSlot = async (blockCutoffSlot: Slot): Promise<void> => {
    const earliestAvailableSlot = Math.max(this.chain.earliestAvailableSlot, blockCutoffSlot);
    if (earliestAvailableSlot !== this.chain.earliestAvailableSlot) {
      await this.db.earliestAvailableSlot.set(earliestAvailableSlot);
      this.chain.earliestAvailableSlot = earliestAvailableSlot;
    }
  };

  async close(): Promise<void> {
    await this.historicalStateRegen?.close();
  }

  async scrapeMetrics(): Promise<string> {
    return this.historicalStateRegen?.scrapeMetrics() ?? "";
  }

  async getHistoricalStateBySlot(
    slot: number
  ): Promise<{state: Uint8Array; executionOptimistic: boolean; finalized: boolean} | null> {
    const finalizedBlock = this.chain.forkChoice.getFinalizedBlock();

    if (slot >= finalizedBlock.slot) {
      return null;
    }

    // request for finalized state using historical state regen
    const stateSerialized = await this.historicalStateRegen?.getHistoricalState(slot);
    if (!stateSerialized) {
      return null;
    }

    return {state: stateSerialized, executionOptimistic: isOptimisticBlock(finalizedBlock), finalized: true};
  }

  /**
   * Archive the latest finalized state, or the state of `finalized` when given
   * */
  async persistToDisk(finalized?: CheckpointWithHex): Promise<void> {
    // A node started from an unfinalized state never had the states of finalized checkpoints before it
    if (this.chain.forkChoice.getFinalizedBlock().slot < this.chain.anchorStateLatestBlockSlot) {
      this.logger.verbose("Skip archiving finalized state from before the anchor state");
      return;
    }
    return this.statesArchiverStrategy.archiveState(finalized ?? this.chain.forkChoice.getFinalizedCheckpoint());
  }

  //-------------------------------------------------------------------------
  // Event handlers
  //-------------------------------------------------------------------------
  private onFinalizedCheckpoint = (finalized: CheckpointWithHex): void => {
    // Decouple finalized-checkpoint processing from block import. This handler runs synchronously
    // inside the `ChainEvent.forkChoiceFinalized` emit from `forkChoice.onBlock()` during
    // `importBlock()`; deferring the work to the next event-loop tick keeps any failure here off the
    // import call stack, so it can't abort `importBlock()` before `regen.processState()` caches the
    // head post-state — the deep-sync wedge this PR fixes (#9716).
    //
    // `jobQueue.push()` can throw synchronously (queue aborted / full) or reject asynchronously;
    // awaiting it inside the deferred callback funnels both failure modes into the one catch.
    // biome-ignore lint/nursery/noMisusedPromises: the callback catches all errors itself
    callInNextEventLoop(async () => {
      try {
        await this.jobQueue.push(finalized);
      } catch (e) {
        if (!isQueueErrorAborted(e)) {
          this.logger.error(
            "Error queuing finalized checkpoint",
            {epoch: finalized.epoch, rootHex: finalized.rootHex},
            e as Error
          );
        }
      }
    });
  };

  private onCheckpoint = (): void => {
    const headStateRoot = this.chain.forkChoice.getHead().stateRoot;
    this.chain.regen.onCheckpoint(
      this.chain.forkChoice.getFinalizedCheckpoint().epoch,
      this.chain.forkChoice.getJustifiedCheckpoint().epoch,
      headStateRoot
    );

    this.statesArchiverStrategy.onCheckpoint(headStateRoot, this.metrics).catch((err) => {
      this.logger.error("Error during state archive", {archiveMode: this.archiveMode}, err);
    });
  };

  private processFinalizedCheckpoint = async (finalized: CheckpointWithHex): Promise<void> => {
    try {
      const finalizedEpoch = finalized.epoch;
      this.logger.verbose("Start processing finalized checkpoint", {epoch: finalizedEpoch, rootHex: finalized.rootHex});

      // A canonical block still in the write queue would miss its migration to the archive and then be swept
      const writesDrained = await this.chain.drainUnfinalizedWrites();

      // we want to track late imported canonical blocks, but it's not nice to do it at syncig time
      const isNodeSynced = this.chain.clock.currentSlot - this.chain.forkChoice.getHead().slot <= SLOTS_PER_EPOCH;

      let timer = this.metrics?.processFinalizedCheckpoint.durationByTask.startTimer();
      const orphans = await archiveBlocks(
        this.chain.config,
        this.db,
        this.chain.forkChoice,
        this.chain.lightClientServer,
        this.logger,
        finalized,
        this.chain.clock.currentEpoch,
        this.metrics,
        isNodeSynced,
        this.archiveDataEpochs,
        this.chain.opts.dedupePayloads
      );
      timer?.({source: ArchiveStoreTask.ArchiveBlocks});

      if (this.opts.pruneHistory) {
        timer = this.metrics?.processFinalizedCheckpoint.durationByTask.startTimer();
        const {stateCutoffSlot} = await pruneHistory(
          this.chain.config,
          this.db,
          this.logger,
          this.metrics,
          finalizedEpoch,
          this.chain.clock.currentEpoch,
          this.statePruneFromSlot,
          this.advanceEarliestAvailableSlot,
          MAX_PRUNE_BLOCK_SLOTS_PER_RUN
        );
        this.statePruneFromSlot = stateCutoffSlot;
        timer?.({source: ArchiveStoreTask.PruneHistory});
      }

      timer = this.metrics?.processFinalizedCheckpoint.durationByTask.startTimer();
      await this.statesArchiverStrategy.onFinalizedCheckpoint(finalized, this.metrics);
      timer?.({source: ArchiveStoreTask.OnFinalizedCheckpoint});

      // should be after ArchiveBlocksTask to handle restart cleanly
      timer = this.metrics?.processFinalizedCheckpoint.durationByTask.startTimer();
      await this.statesArchiverStrategy.maybeArchiveState(finalized, this.metrics);
      timer?.({source: ArchiveStoreTask.MaybeArchiveState});

      // tasks rely on extended fork choice
      timer = this.metrics?.processFinalizedCheckpoint.durationByTask.startTimer();
      const prunedBlocks = this.chain.forkChoice.prune(finalized.rootHex);
      timer?.({source: ArchiveStoreTask.ForkchoicePrune});

      // Before deleting orphans, since a persisted fork choice that references a deleted block can not be restored. An
      // older one without orphans still can until a newer state is archived, its blocks are in the archive.
      if (
        isNodeSynced ||
        orphans.blocks.length > 0 ||
        orphans.payloads.length > 0 ||
        this.lastPersistForkChoiceEpoch === null ||
        finalizedEpoch - this.lastPersistForkChoiceEpoch >= CATCH_UP_PERSIST_FORK_CHOICE_EVERY_EPOCHS
      ) {
        timer = this.metrics?.processFinalizedCheckpoint.durationByTask.startTimer();
        this.lastPersistForkChoiceEpoch = finalizedEpoch;
        await this.chain.persistForkChoice(PersistForkChoiceReason.finalized);
        timer?.({source: ArchiveStoreTask.PersistForkChoice});
      }

      timer = this.metrics?.processFinalizedCheckpoint.durationByTask.startTimer();
      await deleteOrphanedBlocks(
        this.chain.config,
        this.db,
        this.logger,
        orphans,
        {currentEpoch: this.chain.clock.currentEpoch, finalizedEpoch, finalizedRoot: finalized.rootHex},
        this.chain.opts.persistOrphanedBlocks,
        this.chain.opts.persistOrphanedBlocksDir
      );
      timer?.({source: ArchiveStoreTask.DeleteOrphanedBlocks});

      if (writesDrained) {
        timer = this.metrics?.processFinalizedCheckpoint.durationByTask.startTimer();
        await sweepUnknownHotBlocks(
          this.chain.config,
          this.db,
          this.chain.forkChoice,
          this.logger,
          this.chain.forkChoice.getFinalizedBlock(),
          this.unknownHotEntries,
          this.chain.opts.persistOrphanedBlocks,
          this.chain.opts.persistOrphanedBlocksDir
        );
        timer?.({source: ArchiveStoreTask.SweepUnknownHotBlocks});
      }

      this.logger.verbose("Finish processing finalized checkpoint", {
        epoch: finalizedEpoch,
        rootHex: finalized.rootHex,
        prunedBlocks: prunedBlocks.length,
      });
    } catch (e) {
      if (!this.signal.aborted) {
        this.logger.error("Error processing finalized checkpoint", {epoch: finalized.epoch}, e as Error);
      }
    }
  };
}
