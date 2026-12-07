import path from "node:path";
import {ChainForkConfig} from "@lodestar/config";
import {KeyValue} from "@lodestar/db";
import {
  CheckpointWithHex,
  ExecutionStatus,
  IForkChoice,
  PayloadStatus,
  ProtoBlock,
  isGloasBlock,
} from "@lodestar/fork-choice";
import {ForkSeq, SLOTS_PER_EPOCH} from "@lodestar/params";
import {computeEpochAtSlot, computeStartSlotAtEpoch, getBlobDataRetentionStartEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot} from "@lodestar/types";
import {Logger, fromHex, prettyPrintIndices, toRootHex} from "@lodestar/utils";
import {IBeaconDb} from "../../../db/index.js";
import {BlockArchiveBatchPutBinaryItem, encodeArchivedHeaderEnvelope} from "../../../db/repositories/index.js";
import {Metrics} from "../../../metrics/metrics.js";
import {ensureDir, writeIfNotExist} from "../../../util/file.js";
import {toSignedHeaderEnvelope} from "../../../util/headerEnvelope.js";
import {
  BlockRootHex,
  getSlotFromExecutionPayloadEnvelopeSerialized,
  getSlotFromSignedBeaconBlockSerialized,
} from "../../../util/sszBytes.js";
import {LightClientServer} from "../../lightClient/index.js";

// Process in chunks to avoid OOM
// this number of blocks per chunk is tested in e2e test blockArchive.test.ts
// TODO: Review after merge since the size of blocks will increase significantly
const BLOCK_BATCH_SIZE = 256;
const BLOB_SIDECAR_BATCH_SIZE = 32;

/**
 * Bound the expired slots pruned per finalized checkpoint, so a large backlog is drained over many runs instead
 * of stalling one. The cutoff can be far ahead when finality resumes after a long period of non-finality or when
 * `archiveDataEpochs` is lowered.
 */
export const MAX_PRUNE_BLOB_SLOTS_PER_RUN = 4096;
/**
 * Applied separately to the flat files and the legacy LevelDB archive. Lower than the blob limit since each
 * flat file slot is a directory removal (~0.5 to 0.8 ms on ext4) rather than a key delete, which keeps a run
 * around 130 to 200 ms, in line with `MAX_PRUNE_BLOCK_SLOTS_PER_RUN`.
 */
export const MAX_PRUNE_DATA_COLUMN_SLOTS_PER_RUN = 256;

type BlockRootSlot = {slot: Slot; root: Uint8Array};

/**
 * Why a finalized-canonical block was imported after the attestation cutoff.
 */
export enum LateCanonicalBlockReason {
  // received on time, but finished importing after the attestation cutoff
  SlowImport = "slow_import",
  // block reached this node late on the network thread
  LateReceive = "late_receive",
}

/**
 * Persist orphaned block to disk
 */
async function persistOrphanedBlock(
  slot: Slot,
  blockRoot: BlockRootHex,
  bytes: Uint8Array,
  opts: {
    persistOrphanedBlocksDir: string;
  }
) {
  const dirpath = path.join(opts.persistOrphanedBlocksDir ?? "orphaned_blocks");
  const filepath = path.join(dirpath, `${slot}_${blockRoot}.ssz`);
  await ensureDir(dirpath);
  await writeIfNotExist(filepath, bytes);
}

/**
 * Oldest epoch for which data column sidecars are kept
 */
export function getDataColumnSidecarsMinEpoch(
  config: ChainForkConfig,
  currentEpoch: Epoch,
  archiveDataEpochs?: number
): Epoch {
  return Math.min(getBlobDataRetentionStartEpoch(config, currentEpoch), currentEpoch - (archiveDataEpochs ?? 0));
}

/**
 * Archives finalized blocks from active bucket to archive bucket.
 *
 * Only archive blocks on the same chain to the finalized checkpoint.
 * Each run should move all finalized blocks to blockArhive db to make it consistent
 * to stateArchive, so that the node always work well when we restart.
 * Note that the finalized block still stay in forkchoice to check finalize checkpoint of next onBlock calls,
 * the next run should not reprocess finalzied block of this run.
 */
export async function archiveBlocks(
  config: ChainForkConfig,
  db: IBeaconDb,
  forkChoice: IForkChoice,
  lightclientServer: LightClientServer | undefined,
  logger: Logger,
  finalizedCheckpoint: CheckpointWithHex,
  currentEpoch: Epoch,
  metrics: Metrics | null,
  isNodeSynced: boolean,
  archiveDataEpochs?: number,
  dedupePayloads = true
): Promise<OrphanedBlocks> {
  // Use fork choice to determine the blocks to archive and delete.
  // `ancestors` is the canonical walk back from the finalized root, including the previous finalized
  // block as its last element.
  const {ancestors: finalizedCanonicalBlocks, nonAncestors: finalizedNonCanonicalBlocks} =
    forkChoice.getAllAncestorAndNonAncestorBlocksDefaultStatus(finalizedCheckpoint.rootHex);

  // NOTE: The finalized block will be exactly the first block of `epoch` or previous
  const finalizedPostDeneb = finalizedCheckpoint.epoch >= config.DENEB_FORK_EPOCH;
  const finalizedPostFulu = finalizedCheckpoint.epoch >= config.FULU_FORK_EPOCH;
  const finalizedPostGloas = finalizedCheckpoint.epoch >= config.GLOAS_FORK_EPOCH;

  const finalizedCanonicalBlockRoots: BlockRootSlot[] = finalizedCanonicalBlocks.map((block) => ({
    slot: block.slot,
    root: fromHex(block.blockRoot),
  }));

  const logCtx = {currentEpoch, finalizedEpoch: finalizedCheckpoint.epoch, finalizedRoot: finalizedCheckpoint.rootHex};

  // `finalizedCanonicalBlocks` is newest -> oldest; its LAST element is the previous-finalized
  // boundary block, already audited on the prior run, so exclude it to avoid double counting.
  if (isNodeSynced && finalizedCanonicalBlocks.length > 1) {
    const lateBlocks = finalizedCanonicalBlocks.slice(0, -1).filter((block) => !block.importedTimely);
    if (lateBlocks.length > 0) {
      let slowImport = 0;
      for (const block of lateBlocks) {
        // received late => late_receive; otherwise we had it on time but were slow to import => slow_import
        const reason = block.timeliness ? LateCanonicalBlockReason.SlowImport : LateCanonicalBlockReason.LateReceive;
        if (block.timeliness) slowImport++;
        metrics?.importBlock.lateCanonicalBlock.inc({reason});
      }
      const lateSlots = lateBlocks.map((block) => block.slot).sort((a, b) => a - b);
      logger.verbose("Late imported canonical blocks", {
        ...logCtx,
        count: lateBlocks.length,
        slowImport,
        lateReceive: lateBlocks.length - slowImport,
        slotRange: prettyPrintIndices(lateSlots),
      });
    }
  }

  if (finalizedCanonicalBlockRoots.length > 0) {
    const migratedSlots = await migrateBlocksFromHotToColdDb(db, logger, finalizedCanonicalBlockRoots);
    logger.verbose("Migrated blocks from hot DB to cold DB", {
      ...logCtx,
      fromSlot: finalizedCanonicalBlockRoots[0].slot,
      toSlot: finalizedCanonicalBlockRoots.at(-1)?.slot,
      size: finalizedCanonicalBlockRoots.length,
      migratedEntries: migratedSlots.length,
      slotRange: prettyPrintIndices(migratedSlots),
    });

    if (finalizedPostDeneb) {
      const migratedEntries = await migrateBlobSidecarsFromHotToColdDb(
        config,
        db,
        logger,
        finalizedCanonicalBlockRoots,
        currentEpoch
      );
      logger.verbose("Migrated blobSidecars from hot DB to cold DB", {...logCtx, migratedEntries});
    }

    if (finalizedPostGloas) {
      const migratedSlots = await migrateExecutionPayloadEnvelopesFromHotToColdDb(
        config,
        db,
        logger,
        finalizedCanonicalBlocks,
        dedupePayloads
      );
      logger.verbose("Migrated executionPayloadEnvelopes from hot DB to cold DB", {
        ...logCtx,
        migratedEntries: migratedSlots.length,
        slotRange: prettyPrintIndices(migratedSlots),
      });
    }
  }

  const canonicalRoots = new Set(finalizedCanonicalBlocks.map((block) => block.blockRoot));
  const orphanedBlocks: ProtoBlock[] = [];
  const orphanedPayloads: ProtoBlock[] = [];

  for (const block of finalizedNonCanonicalBlocks) {
    if (block.payloadStatus === PayloadStatus.FULL) {
      orphanedPayloads.push(block);
    }
    // Every Gloas block gets EMPTY before FULL. If only FULL survives pruning, an earlier archive run
    // already handled the root's block-level data.
    const isBlockNode = !isGloasBlock(block) || block.payloadStatus === PayloadStatus.EMPTY;
    if (isBlockNode && !canonicalRoots.has(block.blockRoot)) {
      orphanedBlocks.push(block);
    }
  }
  const orphanedBlockRoots = orphanedBlocks.map((block) => fromHex(block.blockRoot));

  // Delete expired blobs
  // Keep only `[current_epoch - max(MIN_EPOCHS_FOR_BLOB_SIDECARS_REQUESTS, archiveDataEpochs)]`
  // if archiveDataEpochs set to Infinity do not prune`
  if (finalizedPostDeneb) {
    if (archiveDataEpochs !== Infinity) {
      const blobsArchiveWindow = Math.max(config.MIN_EPOCHS_FOR_BLOB_SIDECARS_REQUESTS, archiveDataEpochs ?? 0);
      const blobSidecarsMinEpoch = currentEpoch - blobsArchiveWindow;
      if (blobSidecarsMinEpoch >= config.DENEB_FORK_EPOCH) {
        const slotsToDelete = await db.blobSidecarsArchive.keys({
          lt: computeStartSlotAtEpoch(blobSidecarsMinEpoch),
          limit: MAX_PRUNE_BLOB_SLOTS_PER_RUN,
        });
        if (slotsToDelete.length > 0) {
          await db.blobSidecarsArchive.batchDelete(slotsToDelete);
          logger.verbose(`blobSidecars prune: batchDelete range ${slotsToDelete[0]}..${slotsToDelete.at(-1)}`, logCtx);
        } else {
          logger.verbose(`blobSidecars prune: no entries before epoch ${blobSidecarsMinEpoch}`, logCtx);
        }
      }
    } else {
      logger.verbose("blobSidecars pruning skipped: archiveDataEpochs set to Infinity", logCtx);
    }
  }

  // Delete expired data column sidecars
  // Keep only `[current_epoch - max(MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS, archiveDataEpochs)]`
  if (finalizedPostFulu) {
    if (archiveDataEpochs !== Infinity) {
      const dataColumnSidecarsMinEpoch = getDataColumnSidecarsMinEpoch(config, currentEpoch, archiveDataEpochs);
      if (dataColumnSidecarsMinEpoch >= config.FULU_FORK_EPOCH) {
        const columnsPruneSlot = computeStartSlotAtEpoch(dataColumnSidecarsMinEpoch);
        const prunedColumnSlots = await db.dataColumns.pruneBefore(
          columnsPruneSlot,
          MAX_PRUNE_DATA_COLUMN_SLOTS_PER_RUN
        );
        if (prunedColumnSlots.length > 0) {
          logger.verbose("dataColumnSidecars prune", {
            ...logCtx,
            slotRange: prettyPrintIndices(prunedColumnSlots),
            numOfSlots: prunedColumnSlots.length,
          });
        } else {
          logger.verbose("dataColumnSidecars prune: no entries before slot", {...logCtx, slot: columnsPruneSlot});
        }
      } else {
        logger.verbose(
          `dataColumnSidecars pruning skipped: ${dataColumnSidecarsMinEpoch} is before fulu fork epoch ${config.FULU_FORK_EPOCH}`,
          logCtx
        );
      }
    } else {
      logger.verbose("dataColumnSidecars pruning skipped: archiveDataEpochs set to Infinity", logCtx);
    }
  }

  // Pruning potential checkpoint data
  const finalizedCanonicalNonCheckpointBlocks = getNonCheckpointBlocks(finalizedCanonicalBlockRoots);
  const nonCheckpointBlockRoots: Uint8Array[] = [...orphanedBlockRoots];
  for (const block of finalizedCanonicalNonCheckpointBlocks) {
    nonCheckpointBlockRoots.push(block.root);
  }

  if (lightclientServer) {
    await lightclientServer.pruneNonCheckpointData(nonCheckpointBlockRoots);
  }

  logger.verbose("Archiving of finalized blocks complete", {
    ...logCtx,
    totalArchived: finalizedCanonicalBlocks.length,
  });

  return {blocks: orphanedBlocks, payloads: orphanedPayloads};
}

/**
 * Hot DB data of non-canonical blocks and payloads found by `archiveBlocks()`. Deleted separately with
 * `deleteOrphanedBlocks()` once fork choice is pruned, so the last persisted fork choice never references a
 * deleted block.
 */
export type OrphanedBlocks = {
  /** Non-canonical block nodes, whose block is deleted */
  blocks: ProtoBlock[];
  /** Non-canonical FULL nodes, whose payload envelope, blobs and data columns are deleted */
  payloads: ProtoBlock[];
};

export async function deleteOrphanedBlocks(
  config: ChainForkConfig,
  db: IBeaconDb,
  logger: Logger,
  orphans: OrphanedBlocks,
  finalizedCheckpoint: CheckpointWithHex,
  currentEpoch: Epoch,
  persistOrphanedBlocks?: boolean,
  persistOrphanedBlocksDir?: string
): Promise<void> {
  const {blocks: orphanedBlocks, payloads: orphanedPayloads} = orphans;
  const finalizedPostDeneb = finalizedCheckpoint.epoch >= config.DENEB_FORK_EPOCH;
  const finalizedPostGloas = finalizedCheckpoint.epoch >= config.GLOAS_FORK_EPOCH;
  const logCtx = {currentEpoch, finalizedEpoch: finalizedCheckpoint.epoch, finalizedRoot: finalizedCheckpoint.rootHex};
  const orphanedBlockRoots = orphanedBlocks.map((block) => fromHex(block.blockRoot));

  if (orphanedPayloads.length > 0) {
    const orphanedPayloadRoots = orphanedPayloads.map((block) => fromHex(block.blockRoot));
    const orphanedPayloadLogCtx = {
      ...logCtx,
      count: orphanedPayloads.length,
      slotRange: prettyPrintIndices(orphanedPayloads.map((block) => block.slot).sort((a, b) => a - b)),
    };

    const columnItems = orphanedPayloads
      .filter((block) => config.getForkSeq(block.slot) >= ForkSeq.fulu)
      .map((block) => ({slot: block.slot, blockRoot: block.blockRoot}));
    if (columnItems.length > 0) {
      // Delete sidecars first so their block roots remain available to retry cleanup after a failure or crash.
      await db.dataColumns.deleteMany(columnItems);
      logger.verbose("Deleted non canonical data columns of blocks", {
        ...logCtx,
        blocks: columnItems.length,
        slotRange: prettyPrintIndices(columnItems.map(({slot}) => slot).sort((a, b) => a - b)),
      });
    }

    if (finalizedPostDeneb) {
      await db.blobSidecars.batchDelete(orphanedPayloadRoots);
      logger.verbose("Deleted non canonical blobSidecars from hot DB", orphanedPayloadLogCtx);
    }

    if (finalizedPostGloas) {
      await db.executionPayloadEnvelope.batchDelete(orphanedPayloadRoots);
      logger.verbose("Deleted non canonical executionPayloadEnvelopes from hot DB", orphanedPayloadLogCtx);
    }
  }

  if (orphanedBlocks.length > 0) {
    if (persistOrphanedBlocks) {
      // Persist orphaned blocks to disk before deleting them from hot db
      await Promise.all(
        orphanedBlocks.map(async (block) => {
          const blockBytes = await db.block.getBinary(fromHex(block.blockRoot));
          const blockLogCtx = {slot: block.slot, root: block.blockRoot};
          if (blockBytes) {
            await persistOrphanedBlock(block.slot, block.blockRoot, blockBytes, {
              persistOrphanedBlocksDir: persistOrphanedBlocksDir ?? "orphaned_blocks",
            });
            logger.verbose("Persisted orphaned block", {...logCtx, ...blockLogCtx});
          } else {
            logger.debug("Tried to persist orphaned block but no block found", {...logCtx, ...blockLogCtx});
          }
        })
      );
    }

    await db.block.batchDelete(orphanedBlockRoots);
    logger.verbose("Deleted non canonical blocks from hot DB", {
      ...logCtx,
      count: orphanedBlocks.length,
      slotRange: prettyPrintIndices(orphanedBlocks.map((block) => block.slot).sort((a, b) => a - b)),
    });
  }
}

type HotEntry = {slot: Slot; parentRoot: RootHex | null};

/** Hot DB entries unknown to fork choice that were not old enough to sweep yet, kept to avoid re-reading them */
export type UnknownHotEntries = {
  blocks: Map<RootHex, HotEntry>;
  payloadEnvelopes: Map<RootHex, HotEntry>;
  /** Envelopes of canonical blocks the sweep keeps, not read again */
  keptPayloadEnvelopes: Set<RootHex>;
};

/**
 * Clean up hot DB blocks and payload envelopes that fork choice does not know and that are older than the finalized
 * block. `deleteOrphanedBlocks()` only sees orphans that are still in fork choice. This catches the rest, such as
 * blocks written after the last persisted fork choice before a crash, or a cleanup interrupted after pruning.
 *
 * Canonical blocks can be in the same state, when their write landed after the archive run that should have migrated
 * them, or when a restart anchors on a finalized state archived before its blocks. A block is canonical when an
 * archived block, the finalized block or another canonical block has it as parent. Going from the newest slot down,
 * canonical blocks are migrated to the archive instead of deleted. Envelopes of canonical blocks are kept, since
 * whether their payload is canonical is not known here.
 *
 * Precondition: hot DB writes of imported blocks have completed.
 */
export async function sweepUnknownHotBlocks(
  config: ChainForkConfig,
  db: IBeaconDb,
  forkChoice: IForkChoice,
  logger: Logger,
  finalizedBlock: ProtoBlock,
  currentEpoch: Epoch,
  unknownHotEntries: UnknownHotEntries,
  persistOrphanedBlocks?: boolean,
  persistOrphanedBlocksDir?: string
): Promise<{migratedBlocks: number; deletedBlocks: number; deletedPayloadEnvelopes: number}> {
  const finalizedBlockSlot = finalizedBlock.slot;

  const oldBlocks = await findOldUnknownEntries(
    await db.block.keys(),
    (rootHex) => forkChoice.hasBlockHexUnsafe(rootHex),
    (root) => db.block.getBinary(root),
    (bytes) => ({
      slot: getSlotFromSignedBeaconBlockSerialized(bytes),
      parentRoot: toRootHex(getParentRootFromSignedBlock(bytes)),
    }),
    unknownHotEntries.blocks,
    finalizedBlockSlot
  );

  const canonical: BlockRootSlot[] = [];
  const orphans: {root: Uint8Array; slot: Slot}[] = [];
  const canonicalParents = new Set([finalizedBlock.parentRoot]);
  for (const {root, rootHex, entry} of oldBlocks.sort((a, b) => b.entry.slot - a.entry.slot)) {
    if (canonicalParents.has(rootHex) || (await db.blockArchive.getSlotByParentRoot(root)) !== null) {
      canonical.push({slot: entry.slot, root});
      if (entry.parentRoot !== null) canonicalParents.add(entry.parentRoot);
    } else {
      orphans.push({root, slot: entry.slot});
    }
  }
  const canonicalRoots = new Set(canonical.map(({root}) => toRootHex(root)));

  if (canonical.length > 0) {
    const migratedSlots = await migrateBlocksFromHotToColdDb(db, logger, canonical);
    await migrateBlobSidecarsFromHotToColdDb(config, db, logger, canonical, currentEpoch);
    logger.warn("Migrated canonical blocks missed by archiving", {slotRange: prettyPrintIndices(migratedSlots)});
  }

  const oldPayloads = await findOldUnknownEntries(
    await db.executionPayloadEnvelope.keys(),
    (rootHex) => forkChoice.hasPayloadHexUnsafe(rootHex) || unknownHotEntries.keptPayloadEnvelopes.has(rootHex),
    (root) => db.executionPayloadEnvelope.getBinary(root),
    (bytes) => ({slot: getSlotFromExecutionPayloadEnvelopeSerialized(bytes), parentRoot: null}),
    unknownHotEntries.payloadEnvelopes,
    finalizedBlockSlot
  );
  const orphanedPayloads: {root: Uint8Array; slot: Slot}[] = [];
  for (const {root, rootHex, entry} of oldPayloads) {
    if (canonicalRoots.has(rootHex) || (await db.blockArchive.getSlotByRoot(root)) !== null) {
      unknownHotEntries.keptPayloadEnvelopes.add(rootHex);
      continue;
    }
    orphanedPayloads.push({root, slot: entry.slot});
  }

  const columnItems = [...orphans, ...orphanedPayloads]
    .filter(({slot}) => config.getForkSeq(slot) >= ForkSeq.fulu)
    .map(({root, slot}) => ({slot, blockRoot: toRootHex(root)}));
  // Sidecars first, so a failure leaves the block key behind to retry on the next run
  if (columnItems.length > 0) await db.dataColumns.deleteMany(columnItems);
  if (orphanedPayloads.length > 0) {
    await db.executionPayloadEnvelope.batchDelete(orphanedPayloads.map(({root}) => root));
  }
  if (orphans.length > 0) {
    if (persistOrphanedBlocks) {
      for (const {root, slot} of orphans) {
        const bytes = await db.block.getBinary(root);
        if (bytes) {
          await persistOrphanedBlock(slot, toRootHex(root), bytes, {
            persistOrphanedBlocksDir: persistOrphanedBlocksDir ?? "orphaned_blocks",
          });
        }
      }
    }
    const roots = orphans.map(({root}) => root);
    await db.blobSidecars.batchDelete(roots);
    await db.block.batchDelete(roots);
  }

  if (orphans.length > 0 || orphanedPayloads.length > 0) {
    logger.verbose("Swept hot DB entries unknown to fork choice", {
      finalizedBlockSlot,
      blocks: orphans.length,
      blockSlots: prettyPrintIndices(orphans.map(({slot}) => slot).sort((a, b) => a - b)),
      payloadEnvelopes: orphanedPayloads.length,
      payloadEnvelopeSlots: prettyPrintIndices(orphanedPayloads.map(({slot}) => slot).sort((a, b) => a - b)),
    });
  }
  return {
    migratedBlocks: canonical.length,
    deletedBlocks: orphans.length,
    deletedPayloadEnvelopes: orphanedPayloads.length,
  };
}

/**
 * Hot DB entries unknown to fork choice with a slot below `finalizedBlockSlot`. Entries not old enough yet are
 * remembered in `pending`, replacing its previous content, so the next run does not read them again.
 */
async function findOldUnknownEntries(
  roots: Uint8Array[],
  isKnown: (rootHex: RootHex) => boolean,
  getBinary: (root: Uint8Array) => Promise<Uint8Array | null>,
  parse: (bytes: Uint8Array) => {slot: Slot | null; parentRoot: RootHex | null},
  pending: Map<RootHex, HotEntry>,
  finalizedBlockSlot: Slot
): Promise<{root: Uint8Array; rootHex: RootHex; entry: HotEntry}[]> {
  const old: {root: Uint8Array; rootHex: RootHex; entry: HotEntry}[] = [];
  const stillPending = new Map<RootHex, HotEntry>();
  for (const root of roots) {
    const rootHex = toRootHex(root);
    if (isKnown(rootHex)) continue;
    let entry = pending.get(rootHex) ?? null;
    if (entry === null) {
      const bytes = await getBinary(root);
      const parsed = bytes ? parse(bytes) : null;
      if (parsed === null || parsed.slot === null) continue;
      entry = {slot: parsed.slot, parentRoot: parsed.parentRoot};
    }
    if (entry.slot < finalizedBlockSlot) old.push({root, rootHex, entry});
    else stillPending.set(rootHex, entry);
  }
  pending.clear();
  for (const [rootHex, entry] of stillPending) pending.set(rootHex, entry);
  return old;
}

async function migrateBlocksFromHotToColdDb(db: IBeaconDb, logger: Logger, blocks: BlockRootSlot[]): Promise<Slot[]> {
  // The input includes the previous finalized block as the last ancestor; its SignedBeaconBlock
  // was archived on a previous run and is no longer in hot db. `getBinary` returning null for any
  // block in the batch is therefore treated as "already migrated, skip" rather than an error.
  const migratedSlots: Slot[] = [];
  for (let i = 0; i < blocks.length; i += BLOCK_BATCH_SIZE) {
    const toIdx = Math.min(i + BLOCK_BATCH_SIZE, blocks.length);
    const canonicalBlocks = blocks.slice(i, toIdx);

    if (canonicalBlocks.length === 0) break;

    // load Buffer instead of SignedBeaconBlock to improve performance
    const canonicalBlockEntries = (
      await Promise.all(
        canonicalBlocks.map(async (block): Promise<BlockArchiveBatchPutBinaryItem | null> => {
          const blockBuffer = await db.block.getBinary(block.root);
          if (!blockBuffer) {
            logger.debug("Block in forkchoice but missing in hot db, could be already archived", {
              slot: block.slot,
              root: toRootHex(block.root),
            });
            return null;
          }
          return {
            key: block.slot,
            value: blockBuffer,
            slot: block.slot,
            blockRoot: block.root,
            // TODO: Benchmark if faster to slice Buffer or fromHex()
            parentRoot: getParentRootFromSignedBlock(blockBuffer),
          };
        })
      )
    ).filter((entry): entry is BlockArchiveBatchPutBinaryItem => entry !== null);

    if (canonicalBlockEntries.length === 0) continue;

    await Promise.all([
      db.blockArchive.batchPutBinary(canonicalBlockEntries),
      db.block.batchDelete(canonicalBlockEntries.map((entry) => entry.blockRoot)),
    ]);
    for (const entry of canonicalBlockEntries) migratedSlots.push(entry.slot);
  }
  // Ancestor walk is newest to oldest; sort ascending so `prettyPrintIndices` renders cleanly.
  return migratedSlots.sort((a, b) => a - b);
}

/**
 * Migrate blobSidecars from hot db to cold db.
 * @returns true if we do that, false if block is out of range data.
 */
async function migrateBlobSidecarsFromHotToColdDb(
  config: ChainForkConfig,
  db: IBeaconDb,
  logger: Logger,
  blocks: BlockRootSlot[],
  currentEpoch: Epoch
): Promise<number> {
  let migratedWrappedBlobSidecars = 0;
  for (let i = 0; i < blocks.length; i += BLOB_SIDECAR_BATCH_SIZE) {
    const toIdx = Math.min(i + BLOB_SIDECAR_BATCH_SIZE, blocks.length);
    const canonicalBlocks = blocks.slice(i, toIdx);

    // processCanonicalBlocks
    if (canonicalBlocks.length === 0) break;

    // load Buffer instead of ssz deserialized to improve performance
    const canonicalBlobSidecarsEntries: KeyValue<Slot, Uint8Array>[] = (
      await Promise.all(
        canonicalBlocks
          .filter((block) => {
            const blockSlot = block.slot;
            const blockEpoch = computeEpochAtSlot(blockSlot);
            const forkSeq = config.getForkSeq(blockSlot);
            return (
              forkSeq >= ForkSeq.deneb &&
              forkSeq < ForkSeq.fulu &&
              // if block is out of ${config.MIN_EPOCHS_FOR_BLOB_SIDECARS_REQUESTS}, skip this step
              blockEpoch >= currentEpoch - config.MIN_EPOCHS_FOR_BLOB_SIDECARS_REQUESTS
            );
          })
          .map(async (block): Promise<KeyValue<Slot, Uint8Array> | null> => {
            // The ancestor walk includes the boundary (previous finalized) block; on first
            // finalization that boundary is the anchor which has no blob sidecars in hot db.
            // Treat a null hot-db entry as "nothing to migrate" rather than an error.
            const bytes = await db.blobSidecars.getBinary(block.root);
            if (!bytes) {
              logger.debug("BlobSidecars in forkchoice but missing in hot db, could be already archived", {
                slot: block.slot,
                root: toRootHex(block.root),
              });
              return null;
            }
            return {key: block.slot, value: bytes};
          })
      )
    ).filter((e): e is KeyValue<Slot, Uint8Array> => e !== null);

    await Promise.all([
      db.blobSidecarsArchive.batchPutBinary(canonicalBlobSidecarsEntries),
      db.blobSidecars.batchDelete(canonicalBlocks.map((block) => block.root)),
    ]);
    migratedWrappedBlobSidecars += canonicalBlobSidecarsEntries.length;
  }

  return migratedWrappedBlobSidecars;
}

/**
 * Post-gloas given a finalized checkpoint at a block root, payload of that block root
 * is not considered finalized, hence they are archived in the next run.
 *
 * With `dedupePayloads` (default), execution-valid envelopes are archived as header envelopes. Envelopes of
 * still-optimistic blocks are archived in full, since the EL may not serve their bodies, and are not
 * converted later. Archive put + hot delete are one atomic db batch.
 */
export async function migrateExecutionPayloadEnvelopesFromHotToColdDb(
  config: ChainForkConfig,
  db: IBeaconDb,
  logger: Logger,
  canonicalBlocks: ProtoBlock[],
  dedupePayloads: boolean
): Promise<Slot[]> {
  const payloadBlocks = canonicalBlocks.filter(
    (block) => config.getForkSeq(block.slot) >= ForkSeq.gloas && block.payloadStatus === PayloadStatus.FULL
  );
  if (payloadBlocks.length === 0) return [];

  const migratedSlots: Slot[] = [];

  // Process in chunks to bound memory: after a long non-finality period the ancestor walk can span
  // thousands of blocks, and each full envelope is a few hundred KB when deserialized.
  for (let i = 0; i < payloadBlocks.length; i += BLOCK_BATCH_SIZE) {
    const batch = payloadBlocks.slice(i, i + BLOCK_BATCH_SIZE);
    // Only header envelopes need deserializing; full ones are copied as bytes
    const archivedBytesArray = await Promise.all(
      batch.map(async (block) => {
        const root = fromHex(block.blockRoot);
        if (dedupePayloads && block.executionStatus === ExecutionStatus.Valid) {
          const envelope = await db.executionPayloadEnvelope.get(root);
          return envelope === null ? null : encodeArchivedHeaderEnvelope(toSignedHeaderEnvelope(envelope));
        }
        return db.executionPayloadEnvelope.getBinary(root);
      })
    );

    const entries: {slot: Slot; archivedBytes: Uint8Array; hotKey: Uint8Array}[] = [];
    for (let j = 0; j < batch.length; j++) {
      const block = batch[j];
      const archivedBytes = archivedBytesArray[j];
      if (archivedBytes === null) {
        logger.debug("ExecutionPayloadEnvelope in forkchoice but missing in hot db, could be already archived", {
          slot: block.slot,
          root: block.blockRoot,
        });
        continue;
      }

      entries.push({
        slot: block.slot,
        archivedBytes,
        hotKey: db.executionPayloadEnvelope.encodeKey(fromHex(block.blockRoot)),
      });
      migratedSlots.push(block.slot);
    }

    if (entries.length > 0) {
      await db.executionPayloadEnvelopeArchive.batchArchiveAndDeleteHot(entries);
    }
  }

  // Ancestor walk is newest to oldest; sort ascending so `prettyPrintIndices` renders cleanly.
  return migratedSlots.sort((a, b) => a - b);
}

/**
 * ```
 * class SignedBeaconBlock(Container):
 *   message: BeaconBlock [offset - 4 bytes]
 *   signature: BLSSignature [fixed - 96 bytes]
 *
 * class BeaconBlock(Container):
 *   slot: Slot [fixed - 8 bytes]
 *   proposer_index: ValidatorIndex [fixed - 8 bytes]
 *   parent_root: Root [fixed - 32 bytes]
 *   state_root: Root
 *   body: BeaconBlockBody
 * ```
 * From byte: `4 + 96 + 8 + 8 = 116`
 * To byte: `116 + 32 = 148`
 */
export function getParentRootFromSignedBlock(bytes: Uint8Array): Uint8Array {
  return bytes.slice(116, 148);
}

/**
 *
 * @param blocks sequence of linear blocks, from child to ancestor.
 * In ProtoArray.getAllAncestorNodes child nodes are pushed first to the returned array.
 */
export function getNonCheckpointBlocks<T extends {slot: Slot}>(blocks: T[]): T[] {
  // Iterate from lowest child to highest ancestor
  // Look for the checkpoint of the lowest epoch
  // If block at `epoch * SLOTS_PER_EPOCH`, it's a checkpoint.
  // - Then for the previous epoch all blocks but the 0 are NOT checkpoints
  // - Otherwise for the previous epoch the last block is a checkpoint

  if (blocks.length < 1) {
    return [];
  }

  const nonCheckpointBlocks: T[] = [];
  // Start with Infinity to always trigger `blockEpoch < epochPtr` in the first loop
  let epochPtr = Infinity;
  // Assume worst case, since it's unknown if a future epoch will skip the first slot or not.
  // This function must return only blocks that are guaranteed to never become checkpoints.
  let epochPtrHasFirstSlot = false;

  // blocks order: from child to ancestor, decreasing slot
  for (let i = 0; i < blocks.length; i++) {
    let isCheckpoint = false;
    const block = blocks[i];
    const blockEpoch = computeEpochAtSlot(block.slot);

    if (blockEpoch < epochPtr) {
      // If future epoch has skipped the first slot, the last block in the previous epoch is a checkpoint
      if (!epochPtrHasFirstSlot) {
        isCheckpoint = true;
      }

      // Reset epoch pointer
      epochPtr = blockEpoch;
      epochPtrHasFirstSlot = false;
    }

    // The block in the first slot of an epoch is always a checkpoint slot
    if (block.slot % SLOTS_PER_EPOCH === 0) {
      epochPtrHasFirstSlot = true;
      isCheckpoint = true;
    }

    if (!isCheckpoint) {
      nonCheckpointBlocks.push(block);
    }
  }

  return nonCheckpointBlocks;
}
