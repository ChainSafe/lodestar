import {BeaconConfig} from "@lodestar/config";
import {
  CheckpointWithHex,
  ExecutionStatus,
  ForkChoice,
  ForkChoiceOpts,
  ForkChoiceSnapshot,
  ForkChoiceStore,
  IForkChoice,
  PayloadStatus,
  ProtoBlock,
  UpdateHeadOpt,
  decodeForkChoiceSnapshot,
} from "@lodestar/fork-choice";
import {ACTIVE_PRESET, ForkAll, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
} from "@lodestar/state-transition";
import {RootHex, SignedBeaconBlock, Slot, phase0} from "@lodestar/types";
import {Logger, byteArrayEquals, fromHex, toRootHex} from "@lodestar/utils";
import {IBeaconDb} from "../../db/index.js";
import {Metrics} from "../../metrics/index.js";
import {PERSIST_TEMP_STATE_EVERY_EPOCHS} from "../archiveStore/strategies/frequencyStateArchiveStrategy.js";
import {MAX_EPOCH_TO_PROCESS} from "../regen/regen.js";
import {CPStateDatastore, checkpointToDatastoreKey, datastoreKeyToCheckpoint} from "../stateCache/datastore/index.js";
import {toCheckpointHex} from "../stateCache/persistentCheckpointsCache.js";
import {CheckpointHex} from "../stateCache/types.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore} from "./snapshotStore.js";

type CheckpointState = {checkpoint: phase0.Checkpoint; state: IBeaconStateView};

/**
 * A persisted fork choice validated against the DB, with the state of its head already rebuilt, so the chain starts
 * with every state its head needs
 */
export type RestoredForkChoice = {
  snapshot: ForkChoiceSnapshot;
  /** Slot the fork choice was advanced to, the chain advances its own instance to the same slot */
  slot: Slot;
  head: {blockRoot: RootHex; stateRoot: RootHex};
  headState: IBeaconStateView;
  /**
   * Checkpoint states of the head chain, from the one the head state was replayed from, unless it is the anchor state,
   * up to the epoch of the head. Finality can advance to any of them, and pruning fork choice up to that checkpoint
   * leaves its state as the only one to replay the remaining blocks from.
   */
  checkpointStates: CheckpointState[];
  /** Checkpoint states persisted by the last run to take over, on any branch */
  persistedCheckpoints: CheckpointHex[];
};

/** Upper bound of the replay from an archived anchor, which lags finality by at most one archive interval */
const MAX_BLOCKS_TO_REPLAY_FROM_ANCHOR = 2 * PERSIST_TEMP_STATE_EVERY_EPOCHS * SLOTS_PER_EPOCH;

export enum ForkChoiceRestoreResult {
  restored = "restored",
  noSnapshot = "no_snapshot",
  unreadable = "unreadable",
  otherNetwork = "other_network",
  futureSlot = "future_slot",
  finalizedNotFromAnchor = "finalized_not_from_anchor",
  tooFarFromAnchor = "too_far_from_anchor",
  missingFinalizedNode = "missing_finalized_node",
  invalidJustified = "invalid_justified",
  restoreFailed = "restore_failed",
  /** The head is too far from the finalized state, and from any usable persisted checkpoint state */
  tooFarToRegen = "too_far_to_regen",
  replayFailed = "replay_failed",
  missingBlock = "missing_block",
  missingPayloadEnvelope = "missing_payload_envelope",
  /** Validated here but the chain failed to rebuild the same fork choice */
  chainInitFailed = "chain_init_failed",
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
 *
 * Each one is used once. They are removed first, and the chain persists again once new votes advance finality past the
 * restored fork choice, so a start that crashes or gets stuck before that is followed by one from the anchor state.
 */
export async function loadPersistedForkChoice(
  modules: LoadModules & {metrics: Metrics | null}
): Promise<RestoredForkChoice | null> {
  const {store, logger, metrics} = modules;
  const timer = metrics?.forkChoiceSnapshot.restoreDuration.startTimer();
  const {snapshots, errors} = await store.readAll();
  try {
    await store.clear();
  } catch (e) {
    logger.warn("Ignoring persisted fork choice that could not be removed", {}, e as Error);
    metrics?.forkChoiceSnapshot.restoreResult.inc({result: ForkChoiceRestoreResult.restoreFailed});
    timer?.();
    return null;
  }
  for (const error of errors) {
    logger.warn("Ignoring unreadable persisted fork choice", {}, error);
    metrics?.forkChoiceSnapshot.restoreResult.inc({result: ForkChoiceRestoreResult.unreadable});
  }

  for (const {meta, snapshotBytes} of snapshots) {
    try {
      // Counted as restored by the chain once it rebuilds the fork choice
      const restored = await validateSnapshot(meta, snapshotBytes, modules);
      logger.info("Validated persisted fork choice", {
        generation: meta.generation,
        snapshotSlot: restored.snapshot.currentSlot,
        nodes: restored.snapshot.nodes.length,
        finalizedEpoch: restored.snapshot.finalized.epoch,
        rebuiltCheckpoints: restored.checkpointStates.length,
        persistedCheckpoints: restored.persistedCheckpoints.length,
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

type LoadModules = {
  config: BeaconConfig;
  forkChoiceOpts: ForkChoiceOpts;
  store: ForkChoiceSnapshotStore;
  cpStateDatastore: CPStateDatastore;
  db: IBeaconDb;
  anchorState: IBeaconStateView;
  currentSlot: Slot;
  logger: Logger;
};

async function validateSnapshot(
  meta: ForkChoiceSnapshotMeta,
  snapshotBytes: Uint8Array,
  {config, forkChoiceOpts, cpStateDatastore, db, anchorState, currentSlot, logger}: LoadModules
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
  const {finalized} = snapshot;
  // The archive has moved past this fork choice, or a different chain was checkpoint synced since
  if (finalized.epoch < anchor.epoch || (finalized.epoch === anchor.epoch && finalized.rootHex !== anchorRootHex)) {
    throw new RestoreRejected(ForkChoiceRestoreResult.finalizedNotFromAnchor, {
      finalizedEpoch: finalized.epoch,
      anchorEpoch: anchor.epoch,
    });
  }
  if (!snapshot.nodes.some((node) => node.blockRoot === finalized.rootHex)) {
    throw new RestoreRejected(ForkChoiceRestoreResult.missingFinalizedNode, {root: finalized.rootHex});
  }
  // The head must descend from the justified block, which no later verdict can invalidate. Only the anchor state can
  // lead to another branch. A Gloas block's own payload, on its FULL node, is not part of the checkpoint.
  const justifiedRoots = [snapshot.justified.checkpoint.rootHex, snapshot.unrealizedJustified.checkpoint.rootHex];
  const invalidJustified = snapshot.nodes.find(
    (node) =>
      node.executionStatus === ExecutionStatus.Invalid &&
      justifiedRoots.includes(node.blockRoot) &&
      (node.parentBlockHash === null || node.payloadStatus !== PayloadStatus.FULL)
  );
  if (invalidJustified) {
    throw new RestoreRejected(ForkChoiceRestoreResult.invalidJustified, {root: invalidJustified.blockRoot});
  }

  // Restore and advance a throwaway fork choice the same way the chain will, to find the head and fall back here on
  // any error instead of failing the node start
  let dryRun: ForkChoice;
  try {
    const store = ForkChoiceStore.fromSnapshot(
      snapshot,
      () => snapshot.justified.balances,
      () => null
    );
    dryRun = ForkChoice.fromSnapshot(config, store, snapshot, null, forkChoiceOpts);
    advanceRestoredForkChoice(dryRun, currentSlot);
  } catch (e) {
    throw new RestoreRejected(ForkChoiceRestoreResult.restoreFailed, {error: (e as Error).message});
  }
  const head = dryRun.getHead();

  // Unfinalized blocks and payloads must still be stored. Nodes up to the finalized block are skipped, the head state
  // replay starts above them.
  const finalizedBlockSlot = snapshot.nodes.find((node) => node.blockRoot === finalized.rootHex)?.slot ?? 0;
  for (const node of snapshot.nodes) {
    // A late payload variant left behind by pruning references an orphan whose data is already deleted
    const isPrunedPayloadVariant = node.parent === undefined && node.parentBlockHash !== null;
    if (node.slot <= finalizedBlockSlot || isPrunedPayloadVariant) continue;
    const root = fromHex(node.blockRoot);
    if (!(await db.block.has(root))) {
      // A crash between migrating newly finalized blocks to the archive and persisting the pruned fork choice leaves
      // canonical nodes whose block and payload are only in the archive
      if ((await db.blockArchive.getSlotByRoot(root)) !== null) continue;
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

  // Checked whichever state the head is replayed from, a persisted one alone does not tell which chain it belongs to
  const rootsFromAnchor = await getBlockRootsFromAnchor(db, anchorState, finalized);

  const persistedCheckpoints = new Set(await getUsablePersistedCheckpoints(cpStateDatastore, snapshot));

  // The head state is replayed from the finalized state when close enough, which also rebuilds the checkpoint states
  // finality can advance to. Otherwise from the newest persisted state of its chain, the older ones stay on disk.
  const isFinalizedInReach =
    head.slot - computeStartSlotAtEpoch(finalized.epoch) <= MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH;
  const base: CheckpointState = isFinalizedInReach
    ? {
        state: await replayToFinalizedState(db, anchorState, finalized, rootsFromAnchor, logger),
        checkpoint: {epoch: finalized.epoch, root: finalized.root},
      }
    : await loadNewestHeadCheckpointState(cpStateDatastore, persistedCheckpoints, dryRun, head, anchorState, logger);

  let replayed: {headState: IBeaconStateView; checkpointStates: CheckpointState[]};
  try {
    replayed = await replayToHeadState(db, dryRun, head, base);
  } catch (e) {
    if (base.state !== anchorState) base.state.release();
    throw e;
  }
  const {headState, checkpointStates} = replayed;
  return {
    snapshot,
    slot: currentSlot,
    head: {blockRoot: head.blockRoot, stateRoot: head.stateRoot},
    headState,
    checkpointStates: base.state === anchorState ? checkpointStates : [base, ...checkpointStates],
    persistedCheckpoints: Array.from(persistedCheckpoints),
  };
}

/**
 * Checkpoint states persisted by the last run that an imported block confirms: the verified state root of the
 * checkpoint block covers its own post-state, the one of a child block covers the state it was applied on. Any other
 * state may come from a faulty epoch transition, which would also be why no block was imported on top of it.
 */
async function getUsablePersistedCheckpoints(
  cpStateDatastore: CPStateDatastore,
  {nodes, finalized}: ForkChoiceSnapshot
): Promise<CheckpointHex[]> {
  const slots = new Map<RootHex, Slot>();
  const lastChildSlots = new Map<RootHex, Slot>();
  for (const {blockRoot, parentRoot, slot} of nodes) {
    slots.set(blockRoot, slot);
    lastChildSlots.set(parentRoot, Math.max(slot, lastChildSlots.get(parentRoot) ?? 0));
  }

  return (await cpStateDatastore.readKeys())
    .map((key) => toCheckpointHex(datastoreKeyToCheckpoint(key)))
    .filter(({epoch, rootHex}) => {
      const startSlot = computeStartSlotAtEpoch(epoch);
      return (
        epoch >= finalized.epoch &&
        slots.has(rootHex) &&
        (slots.get(rootHex) === startSlot || (lastChildSlots.get(rootHex) ?? 0) >= startSlot)
      );
    });
}

/**
 * Load the newest persisted checkpoint state that the head chain goes through and the head can be replayed from. Drops
 * those that fail to load from `persistedCheckpoints`, the replay rebuilds them.
 */
async function loadNewestHeadCheckpointState(
  cpStateDatastore: CPStateDatastore,
  persistedCheckpoints: Set<CheckpointHex>,
  forkChoice: ForkChoice,
  head: ProtoBlock,
  anchorState: IBeaconStateView,
  logger: Logger
): Promise<CheckpointState> {
  for (const persistedCheckpoint of Array.from(persistedCheckpoints).sort((a, b) => b.epoch - a.epoch)) {
    const {epoch, rootHex} = persistedCheckpoint;
    const startSlot = computeStartSlotAtEpoch(epoch);
    if (startSlot > head.slot) continue;
    if (head.slot - startSlot > MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH) break;
    if (forkChoice.getAncestor(head.blockRoot, startSlot).blockRoot !== rootHex) continue;

    const checkpoint = {epoch, root: fromHex(rootHex)};
    try {
      const stateBytes = await cpStateDatastore.read(checkpointToDatastoreKey(checkpoint));
      if (stateBytes === null) continue;
      // Shares validators with the anchor state, and adds validators deposited since to the shared pubkey cache
      const state = anchorState.loadOtherState(stateBytes, undefined, {
        preloadValidatorsAndBalances: true,
        skipSyncPubkeys: false,
      });
      return {state, checkpoint};
    } catch (e) {
      persistedCheckpoints.delete(persistedCheckpoint);
      logger.warn("Failed to load persisted checkpoint state", {epoch, root: rootHex}, e as Error);
    }
  }
  throw new RestoreRejected(ForkChoiceRestoreResult.tooFarToRegen, {headSlot: head.slot});
}

/**
 * Advance a restored fork choice to `slot`. Ticking slot by slot pulls up checkpoints at epoch boundaries as if live,
 * with fast confirmation paused since it would recompute the head on every slot of the downtime. Sync pauses it again
 * while not synced.
 */
export function advanceRestoredForkChoice(forkChoice: IForkChoice, slot: Slot): void {
  forkChoice.pauseFastConfirmation();
  try {
    forkChoice.updateTime(slot);
  } finally {
    forkChoice.resumeFastConfirmation();
  }
  forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
}

/**
 * Replay the stored blocks between the base checkpoint state and the head. Also returns the state of each checkpoint
 * in between, which the replay goes through anyway.
 */
async function replayToHeadState(
  db: IBeaconDb,
  forkChoice: ForkChoice,
  head: ProtoBlock,
  base: CheckpointState
): Promise<{headState: IBeaconStateView; checkpointStates: CheckpointState[]}> {
  const baseRootHex = toRootHex(base.checkpoint.root);
  const checkpointStates: CheckpointState[] = [];
  // The head is the base block itself, whose checkpoint state serves as head state like for a fresh anchor
  if (head.blockRoot === baseRootHex) return {headState: base.state, checkpointStates};

  const roots: RootHex[] = [head.blockRoot];
  for (const block of forkChoice.iterateAncestorBlocks(head.blockRoot, head.payloadStatus)) {
    if (block.blockRoot === baseRootHex) break;
    roots.push(block.blockRoot);
  }

  let state = base.state;
  let parentRoot = base.checkpoint.root;
  let isCheckpointState = true;
  try {
    for (const rootHex of roots.reverse()) {
      const root = fromHex(rootHex);
      const block = await getStoredBlock(db, root);
      if (block === null) throw new RestoreRejected(ForkChoiceRestoreResult.missingBlock, {root: rootHex});
      const {slot} = block.message;

      // The parent is the checkpoint block of every epoch that starts before this block
      for (let epoch = computeEpochAtSlot(state.slot) + 1; computeStartSlotAtEpoch(epoch) < slot; epoch++) {
        state = processReplayedSlots(state, computeStartSlotAtEpoch(epoch), isCheckpointState);
        isCheckpointState = true;
        checkpointStates.push({checkpoint: {epoch, root: parentRoot}, state});
      }

      state = transitionReplayedBlock(state, block, isCheckpointState);
      isCheckpointState = slot % SLOTS_PER_EPOCH === 0;
      if (isCheckpointState) {
        checkpointStates.push({checkpoint: {epoch: computeEpochAtSlot(slot), root}, state});
      }
      parentRoot = root;
    }
    if (toRootHex(state.hashTreeRoot()) !== head.stateRoot) {
      throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {slot: head.slot, root: head.blockRoot});
    }
  } catch (e) {
    for (const checkpointState of checkpointStates) checkpointState.state.release();
    if (!isCheckpointState) state.release();
    throw e;
  }
  return {headState: state, checkpointStates};
}

/** Newly finalized blocks are in the hot DB until the next archive run, and only in the archive after it */
async function getStoredBlock(db: IBeaconDb, root: Uint8Array): Promise<SignedBeaconBlock<ForkAll> | null> {
  return (await db.block.get(root)) ?? (await db.blockArchive.getByRoot(root));
}

/**
 * Apply an already imported block, trusting its signatures, payload and data availability. `keepSource` when the source
 * state stays in use, by the chain or the state caches, otherwise it is released.
 */
function transitionReplayedBlock(
  state: IBeaconStateView,
  block: SignedBeaconBlock<ForkAll>,
  keepSource: boolean
): IBeaconStateView {
  try {
    return state.stateTransition(
      {block},
      {
        executionPayloadStatus: ExecutionPayloadStatus.valid,
        dataAvailabilityStatus: DataAvailabilityStatus.Available,
        verifyStateRoot: false,
        verifyProposer: false,
        verifySignatures: false,
        dontTransferCache: keepSource,
      },
      {}
    );
  } catch (e) {
    throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {
      slot: block.message.slot,
      error: (e as Error).message,
    });
  } finally {
    if (!keepSource) state.release();
  }
}

function processReplayedSlots(state: IBeaconStateView, slot: Slot, keepSource: boolean): IBeaconStateView {
  try {
    return state.processSlots(slot, {dontTransferCache: keepSource});
  } catch (e) {
    throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {slot, error: (e as Error).message});
  } finally {
    if (!keepSource) state.release();
  }
}

/**
 * Walk the stored blocks from the finalized block back to the anchor block. Returns the roots after the anchor block in
 * ascending order, or rejects the snapshot when its finalized block does not descend from the anchor.
 */
async function getBlockRootsFromAnchor(
  db: IBeaconDb,
  anchorState: IBeaconStateView,
  finalized: CheckpointWithHex
): Promise<Uint8Array[]> {
  const anchorRootHex = toRootHex(anchorState.computeAnchorCheckpoint().checkpoint.root);
  // Only roots are kept, each block is read again when replayed to bound memory
  const roots: Uint8Array[] = [];
  for (let rootHex = finalized.rootHex; rootHex !== anchorRootHex; ) {
    if (roots.length >= MAX_BLOCKS_TO_REPLAY_FROM_ANCHOR) {
      throw new RestoreRejected(ForkChoiceRestoreResult.tooFarFromAnchor, {finalizedEpoch: finalized.epoch});
    }
    const root = fromHex(rootHex);
    const block = await getStoredBlock(db, root);
    if (block === null || block.message.slot <= anchorState.latestBlockHeader.slot) {
      throw new RestoreRejected(ForkChoiceRestoreResult.finalizedNotFromAnchor, {root: rootHex});
    }
    roots.push(root);
    rootHex = toRootHex(block.message.parentRoot);
  }
  return roots.reverse();
}

/**
 * After a crash the anchor is the last archived finalized state, which can be up to PERSIST_TEMP_STATE_EVERY_EPOCHS
 * behind the snapshot. Replay the canonical blocks in between to get the snapshot's finalized checkpoint state.
 */
async function replayToFinalizedState(
  db: IBeaconDb,
  anchorState: IBeaconStateView,
  finalized: CheckpointWithHex,
  roots: Uint8Array[],
  logger: Logger
): Promise<IBeaconStateView> {
  if (roots.length === 0) return anchorState;

  logger.info("Replaying archived blocks to the persisted finalized checkpoint", {
    blocks: roots.length,
    anchorSlot: anchorState.slot,
    finalizedEpoch: finalized.epoch,
  });
  const startMs = Date.now();
  let state = anchorState;
  try {
    for (const root of roots) {
      const block = await getStoredBlock(db, root);
      if (block === null) throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {root: toRootHex(root)});
      state = transitionReplayedBlock(state, block, state === anchorState);
      if (!byteArrayEquals(state.hashTreeRoot(), block.message.stateRoot)) {
        throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {slot: block.message.slot});
      }
    }
  } catch (e) {
    if (state !== anchorState) state.release();
    throw e;
  }
  const checkpointSlot = computeStartSlotAtEpoch(finalized.epoch);
  if (state.slot < checkpointSlot) state = processReplayedSlots(state, checkpointSlot, false);
  logger.info("Replayed archived blocks to the persisted finalized checkpoint", {
    blocks: roots.length,
    finalizedEpoch: finalized.epoch,
    durationMs: Date.now() - startMs,
  });
  return state;
}
