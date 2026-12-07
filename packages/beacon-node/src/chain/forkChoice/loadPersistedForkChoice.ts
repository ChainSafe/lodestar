import {ChainForkConfig} from "@lodestar/config";
import {
  ForkChoice,
  ForkChoiceSnapshot,
  ForkChoiceStore,
  PayloadStatus,
  decodeForkChoiceSnapshot,
} from "@lodestar/fork-choice";
import {ACTIVE_PRESET, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Slot} from "@lodestar/types";
import {Logger, fromHex, toRootHex} from "@lodestar/utils";
import {IBeaconDb} from "../../db/index.js";
import {Metrics} from "../../metrics/index.js";
import {MAX_EPOCH_TO_PROCESS} from "../regen/regen.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore} from "./snapshotStore.js";

export type RestoredForkChoice = {
  snapshot: ForkChoiceSnapshot;
  /** Checkpoint state to regen the head from, null when the anchor state is the snapshot's finalized state */
  seedState: IBeaconStateView | null;
  generation: number;
};

export enum ForkChoiceRestoreResult {
  restored = "restored",
  noSnapshot = "no_snapshot",
  unreadable = "unreadable",
  otherNetwork = "other_network",
  futureSlot = "future_slot",
  finalizedBehindAnchor = "finalized_behind_anchor",
  missingFinalizedNode = "missing_finalized_node",
  restoreFailed = "restore_failed",
  headNotFromSeedState = "head_not_from_seed_state",
  tooFarFromSeedState = "too_far_from_seed_state",
  missingBlock = "missing_block",
  missingPayloadEnvelope = "missing_payload_envelope",
  noSeedState = "no_seed_state",
  seedStateMismatch = "seed_state_mismatch",
}

class RestoreRejected extends Error {
  constructor(
    readonly result: ForkChoiceRestoreResult,
    readonly detail: Record<string, string | number> = {}
  ) {
    super(result);
  }
}

/**
 * Load the newest persisted fork choice that is consistent with the DB and the anchor state. Returns null, after
 * logging why, when none is usable, so the node starts from the anchor state as without persistence.
 */
export async function loadPersistedForkChoice({
  config,
  store,
  db,
  anchorState,
  currentSlot,
  logger,
  metrics,
}: {
  config: ChainForkConfig;
  store: ForkChoiceSnapshotStore;
  db: IBeaconDb;
  anchorState: IBeaconStateView;
  currentSlot: Slot;
  logger: Logger;
  metrics: Metrics | null;
}): Promise<RestoredForkChoice | null> {
  const timer = metrics?.forkChoiceSnapshot.restoreDuration.startTimer();
  const {snapshots, errors} = await store.readAll();
  for (const error of errors) {
    logger.warn("Ignoring unreadable persisted fork choice", {}, error);
    metrics?.forkChoiceSnapshot.restoreResult.inc({result: ForkChoiceRestoreResult.unreadable});
  }

  for (const {meta, snapshotBytes} of snapshots) {
    try {
      const restored = await validateSnapshot(config, store, meta, snapshotBytes, db, anchorState, currentSlot);
      metrics?.forkChoiceSnapshot.restoreResult.inc({result: ForkChoiceRestoreResult.restored});
      logger.info("Restored persisted fork choice", {
        generation: meta.generation,
        snapshotSlot: restored.snapshot.currentSlot,
        nodes: restored.snapshot.nodes.length,
        finalizedEpoch: restored.snapshot.finalized.epoch,
        seedEpoch: meta.seedState?.epoch ?? null,
      });
      timer?.();
      return restored;
    } catch (e) {
      const result = e instanceof RestoreRejected ? e.result : ForkChoiceRestoreResult.unreadable;
      metrics?.forkChoiceSnapshot.restoreResult.inc({result});
      logger.warn(
        "Ignoring persisted fork choice",
        {generation: meta.generation, result, ...(e instanceof RestoreRejected ? e.detail : {})},
        e instanceof RestoreRejected ? undefined : (e as Error)
      );
    }
  }

  if (snapshots.length === 0 && errors.length === 0) {
    metrics?.forkChoiceSnapshot.restoreResult.inc({result: ForkChoiceRestoreResult.noSnapshot});
  }
  timer?.();
  return null;
}

async function validateSnapshot(
  config: ChainForkConfig,
  store: ForkChoiceSnapshotStore,
  meta: ForkChoiceSnapshotMeta,
  snapshotBytes: Uint8Array,
  db: IBeaconDb,
  anchorState: IBeaconStateView,
  currentSlot: Slot
): Promise<RestoredForkChoice> {
  if (meta.genesisValidatorsRoot !== toRootHex(anchorState.genesisValidatorsRoot) || meta.preset !== ACTIVE_PRESET) {
    throw new RestoreRejected(ForkChoiceRestoreResult.otherNetwork, {preset: meta.preset});
  }
  const snapshot = decodeForkChoiceSnapshot(snapshotBytes);
  if (snapshot.currentSlot > currentSlot) {
    throw new RestoreRejected(ForkChoiceRestoreResult.futureSlot, {snapshotSlot: snapshot.currentSlot, currentSlot});
  }

  const anchor = anchorState.computeAnchorCheckpoint().checkpoint;
  const anchorRootHex = toRootHex(anchor.root);
  if (snapshot.finalized.epoch < anchor.epoch) {
    // The archive has moved past this fork choice, its blocks below the anchor may already be pruned
    throw new RestoreRejected(ForkChoiceRestoreResult.finalizedBehindAnchor, {
      finalizedEpoch: snapshot.finalized.epoch,
      anchorEpoch: anchor.epoch,
    });
  }
  if (!snapshot.nodes.some((node) => node.blockRoot === snapshot.finalized.rootHex)) {
    throw new RestoreRejected(ForkChoiceRestoreResult.missingFinalizedNode, {root: snapshot.finalized.rootHex});
  }
  // Restore and advance a throwaway fork choice, so an error falls back here instead of failing the node start
  let dryRun: ForkChoice;
  try {
    const store = ForkChoiceStore.fromSnapshot(
      snapshot,
      () => snapshot.justified.balances,
      () => null
    );
    dryRun = ForkChoice.fromSnapshot(config, store, snapshot, null);
    dryRun.updateTime(currentSlot);
    dryRun.updateHead();
  } catch (e) {
    throw new RestoreRejected(ForkChoiceRestoreResult.restoreFailed, {error: (e as Error).message});
  }

  // The head state is regenerated from the seed or anchor state, regen replays a bounded number of blocks
  const baseSlot = meta.seedState ? computeStartSlotAtEpoch(meta.seedState.epoch) : anchorState.slot;
  let maxNodeSlot = 0;
  for (const node of snapshot.nodes) maxNodeSlot = Math.max(maxNodeSlot, node.slot);
  if (maxNodeSlot - baseSlot > MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH) {
    throw new RestoreRejected(ForkChoiceRestoreResult.tooFarFromSeedState, {baseSlot, maxNodeSlot});
  }

  // Finalized blocks and payloads may already be in the archive, everything above must still be in the hot DB
  for (const node of snapshot.nodes) {
    if (node.slot <= anchorState.slot || node.blockRoot === snapshot.finalized.rootHex) continue;
    const root = fromHex(node.blockRoot);
    if (!(await db.block.has(root))) {
      throw new RestoreRejected(ForkChoiceRestoreResult.missingBlock, {slot: node.slot, root: node.blockRoot});
    }
    if (
      node.parentBlockHash !== null &&
      node.payloadStatus === PayloadStatus.FULL &&
      !(await db.executionPayloadEnvelope.has(root))
    ) {
      throw new RestoreRejected(ForkChoiceRestoreResult.missingPayloadEnvelope, {
        slot: node.slot,
        root: node.blockRoot,
      });
    }
  }

  if (meta.seedState === null) {
    if (anchorRootHex !== snapshot.finalized.rootHex) {
      throw new RestoreRejected(ForkChoiceRestoreResult.noSeedState, {anchorEpoch: anchor.epoch});
    }
    return {snapshot, seedState: null, generation: meta.generation};
  }

  const seed = meta.seedState;
  const seedNode = snapshot.nodes.find((node) => node.blockRoot === seed.root);
  if (seedNode === undefined) {
    throw new RestoreRejected(ForkChoiceRestoreResult.seedStateMismatch, {seedRoot: seed.root});
  }
  // Ticking can move the head to a branch forked below the seed, regen would then start from the anchor
  const head = dryRun.getHead();
  const seedStatus = seedNode.parentBlockHash !== null ? PayloadStatus.PENDING : PayloadStatus.FULL;
  if (!dryRun.isDescendant(seed.root, seedStatus, head.blockRoot, head.payloadStatus)) {
    throw new RestoreRejected(ForkChoiceRestoreResult.headNotFromSeedState, {seedRoot: seed.root});
  }
  let seedBytes: Uint8Array;
  try {
    seedBytes = await store.readSeedState(seed);
  } catch {
    throw new RestoreRejected(ForkChoiceRestoreResult.noSeedState, {seedEpoch: seed.epoch});
  }
  const seedState = anchorState.loadOtherState(seedBytes, undefined, {preloadValidatorsAndBalances: true});
  if (toRootHex(seedState.hashTreeRoot()) !== seed.stateRoot) {
    throw new RestoreRejected(ForkChoiceRestoreResult.seedStateMismatch, {seedEpoch: seed.epoch});
  }
  return {snapshot, seedState, generation: meta.generation};
}
