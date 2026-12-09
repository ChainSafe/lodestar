import {BeaconConfig} from "@lodestar/config";
import {
  CheckpointWithHex,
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
import {ACTIVE_PRESET, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  computeStartSlotAtEpoch,
} from "@lodestar/state-transition";
import {RootHex, SignedBeaconBlock, Slot} from "@lodestar/types";
import {Logger, byteArrayEquals, fromHex, toRootHex} from "@lodestar/utils";
import {IBeaconDb} from "../../db/index.js";
import {Metrics} from "../../metrics/index.js";
import {PERSIST_TEMP_STATE_EVERY_EPOCHS} from "../archiveStore/strategies/frequencyStateArchiveStrategy.js";
import {MAX_EPOCH_TO_PROCESS} from "../regen/regen.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore, hashSeedStateBytes} from "./snapshotStore.js";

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
  /** Checkpoint state the head state was replayed from, null when it is the anchor state */
  baseState: IBeaconStateView | null;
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
  restoreFailed = "restore_failed",
  headNotFromSeedState = "head_not_from_seed_state",
  tooFarToRegen = "too_far_to_regen",
  replayFailed = "replay_failed",
  missingBlock = "missing_block",
  missingPayloadEnvelope = "missing_payload_envelope",
  noSeedState = "no_seed_state",
  seedStateMismatch = "seed_state_mismatch",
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
 */
export async function loadPersistedForkChoice(
  modules: LoadModules & {metrics: Metrics | null}
): Promise<RestoredForkChoice | null> {
  const {store, logger, metrics} = modules;
  const timer = metrics?.forkChoiceSnapshot.restoreDuration.startTimer();
  const {snapshots, errors} = await store.readAll();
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

type LoadModules = {
  config: BeaconConfig;
  forkChoiceOpts: ForkChoiceOpts;
  store: ForkChoiceSnapshotStore;
  db: IBeaconDb;
  anchorState: IBeaconStateView;
  currentSlot: Slot;
  logger: Logger;
};

async function validateSnapshot(
  meta: ForkChoiceSnapshotMeta,
  snapshotBytes: Uint8Array,
  {config, forkChoiceOpts, store, db, anchorState, currentSlot, logger}: LoadModules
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

  // The head state is replayed from a checkpoint state on the head chain: the seed state when the head chain goes
  // through it at its epoch start, else the finalized one
  const maxSlotsToReplay = MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH;
  const {seedState: seed} = meta;
  const isOnSeedChain =
    seed !== null && dryRun.getAncestor(head.blockRoot, computeStartSlotAtEpoch(seed.epoch)).blockRoot === seed.root;
  let base: {state: IBeaconStateView; root: RootHex; isAnchor: boolean};
  if (seed !== null && isOnSeedChain) {
    if (head.slot - computeStartSlotAtEpoch(seed.epoch) > maxSlotsToReplay) {
      throw new RestoreRejected(ForkChoiceRestoreResult.tooFarToRegen, {baseEpoch: seed.epoch, headSlot: head.slot});
    }
    let seedBytes: Uint8Array;
    try {
      seedBytes = await store.readSeedState(seed);
    } catch {
      throw new RestoreRejected(ForkChoiceRestoreResult.noSeedState, {seedEpoch: seed.epoch});
    }
    // Checked before loading, which adds the state's validators to the shared pubkey cache
    if (hashSeedStateBytes(seedBytes) !== seed.bytesHash) {
      throw new RestoreRejected(ForkChoiceRestoreResult.seedStateMismatch, {seedEpoch: seed.epoch});
    }
    // Shares validators with the anchor state, and adds validators deposited since to the shared pubkey cache
    const seedState = anchorState.loadOtherState(seedBytes, undefined, {
      preloadValidatorsAndBalances: true,
      skipSyncPubkeys: false,
    });
    base = {state: seedState, root: seed.root, isAnchor: false};
  } else {
    if (head.slot - computeStartSlotAtEpoch(finalized.epoch) > maxSlotsToReplay) {
      throw new RestoreRejected(
        seed !== null ? ForkChoiceRestoreResult.headNotFromSeedState : ForkChoiceRestoreResult.tooFarToRegen,
        {baseEpoch: finalized.epoch, headSlot: head.slot}
      );
    }
    base =
      anchorRootHex === finalized.rootHex
        ? {state: anchorState, root: anchorRootHex, isAnchor: true}
        : {
            state: await replayToFinalizedState(db, anchorState, finalized, logger),
            root: finalized.rootHex,
            isAnchor: false,
          };
  }

  const headState = await replayToHeadState(db, dryRun, head, base);
  return {
    snapshot,
    slot: currentSlot,
    head: {blockRoot: head.blockRoot, stateRoot: head.stateRoot},
    headState,
    baseState: base.isAnchor ? null : base.state,
  };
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

/** Replay the stored blocks between the base checkpoint state and the head */
async function replayToHeadState(
  db: IBeaconDb,
  forkChoice: ForkChoice,
  head: ProtoBlock,
  base: {state: IBeaconStateView; root: RootHex}
): Promise<IBeaconStateView> {
  // The head is the base block itself, whose checkpoint state serves as head state like for a fresh anchor
  if (head.blockRoot === base.root) return base.state;

  const roots: RootHex[] = [head.blockRoot];
  for (const block of forkChoice.iterateAncestorBlocks(head.blockRoot, head.payloadStatus)) {
    if (block.blockRoot === base.root) break;
    roots.push(block.blockRoot);
  }

  let state = base.state;
  for (const [i, rootHex] of roots.reverse().entries()) {
    const root = fromHex(rootHex);
    const block = (await db.block.get(root)) ?? (await db.blockArchive.getByRoot(root));
    if (block === null) throw new RestoreRejected(ForkChoiceRestoreResult.missingBlock, {root: rootHex});
    state = transitionReplayedBlock(state, block, i === 0);
  }
  if (toRootHex(state.hashTreeRoot()) !== head.stateRoot) {
    throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {slot: head.slot, root: head.blockRoot});
  }
  return state;
}

/** Apply an already imported block, trusting its signatures, payload and data availability */
function transitionReplayedBlock(
  state: IBeaconStateView,
  block: SignedBeaconBlock,
  keepSourceCaches: boolean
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
        // The source state stays in use, by the chain or the state caches
        dontTransferCache: keepSourceCaches,
      },
      {}
    );
  } catch (e) {
    throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {
      slot: block.message.slot,
      error: (e as Error).message,
    });
  }
}

/**
 * After a crash the anchor is the last archived finalized state, which can be up to PERSIST_TEMP_STATE_EVERY_EPOCHS
 * behind the snapshot. Replay the canonical blocks in between to get the snapshot's finalized checkpoint state.
 */
async function replayToFinalizedState(
  db: IBeaconDb,
  anchorState: IBeaconStateView,
  finalized: CheckpointWithHex,
  logger: Logger
): Promise<IBeaconStateView> {
  const anchorRootHex = toRootHex(anchorState.computeAnchorCheckpoint().checkpoint.root);
  // Blocks finalized after the last archive run are still in the hot DB
  const getBlock = async (root: Uint8Array): Promise<SignedBeaconBlock | null> =>
    (await db.block.get(root)) ?? (await db.blockArchive.getByRoot(root));
  // Only roots are kept while walking back, each block is read again when replayed to bound memory
  const roots: Uint8Array[] = [];
  for (let rootHex = finalized.rootHex; rootHex !== anchorRootHex; ) {
    if (roots.length >= MAX_BLOCKS_TO_REPLAY_FROM_ANCHOR) {
      throw new RestoreRejected(ForkChoiceRestoreResult.tooFarFromAnchor, {finalizedEpoch: finalized.epoch});
    }
    const root = fromHex(rootHex);
    const block = await getBlock(root);
    if (block === null || block.message.slot <= anchorState.latestBlockHeader.slot) {
      throw new RestoreRejected(ForkChoiceRestoreResult.finalizedNotFromAnchor, {root: rootHex});
    }
    roots.push(root);
    rootHex = toRootHex(block.message.parentRoot);
  }

  logger.info("Replaying archived blocks to the persisted finalized checkpoint", {
    blocks: roots.length,
    anchorSlot: anchorState.slot,
    finalizedEpoch: finalized.epoch,
  });
  const startMs = Date.now();
  let state = anchorState;
  for (const [i, root] of roots.reverse().entries()) {
    const block = await getBlock(root);
    if (block === null) throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {root: toRootHex(root)});
    state = transitionReplayedBlock(state, block, i === 0);
    if (!byteArrayEquals(state.hashTreeRoot(), block.message.stateRoot)) {
      throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {slot: block.message.slot});
    }
  }
  const checkpointSlot = computeStartSlotAtEpoch(finalized.epoch);
  if (state.slot < checkpointSlot) state = state.processSlots(checkpointSlot);
  logger.info("Replayed archived blocks to the persisted finalized checkpoint", {
    blocks: roots.length,
    finalizedEpoch: finalized.epoch,
    durationMs: Date.now() - startMs,
  });
  return state;
}
