import {BeaconConfig} from "@lodestar/config";
import {
  CheckpointWithHex,
  ForkChoice,
  ForkChoiceSnapshot,
  ForkChoiceStore,
  PayloadStatus,
  decodeForkChoiceSnapshot,
} from "@lodestar/fork-choice";
import {ACTIVE_PRESET, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  computeStartSlotAtEpoch,
  createBeaconStateView,
} from "@lodestar/state-transition";
import {SignedBeaconBlock, Slot} from "@lodestar/types";
import {Logger, byteArrayEquals, fromHex, toRootHex} from "@lodestar/utils";
import {IBeaconDb} from "../../db/index.js";
import {Metrics} from "../../metrics/index.js";
import {PERSIST_TEMP_STATE_EVERY_EPOCHS} from "../archiveStore/strategies/frequencyStateArchiveStrategy.js";
import {MAX_EPOCH_TO_PROCESS} from "../regen/regen.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore} from "./snapshotStore.js";

export type RestoredForkChoice = {
  snapshot: ForkChoiceSnapshot;
  /** Checkpoint state to regen the head from, null when the anchor state is the snapshot's finalized state */
  seedState: IBeaconStateView | null;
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
      const restored = await validateSnapshot(meta, snapshotBytes, modules);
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

type LoadModules = {
  config: BeaconConfig;
  nativeStateTransition: boolean;
  store: ForkChoiceSnapshotStore;
  db: IBeaconDb;
  anchorState: IBeaconStateView;
  currentSlot: Slot;
  logger: Logger;
};

async function validateSnapshot(
  meta: ForkChoiceSnapshotMeta,
  snapshotBytes: Uint8Array,
  {config, nativeStateTransition, store, db, anchorState, currentSlot, logger}: LoadModules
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
  const head = dryRun.getHead();

  // The head state is regenerated from the seed state, or else from the finalized state, replaying hot DB blocks.
  // Regen only uses the seed for blocks after its epoch start, so the head chain must go through it there.
  const {seedState: seed} = meta;
  const baseEpoch = seed?.epoch ?? finalized.epoch;
  if (
    seed !== null &&
    dryRun.getAncestor(head.blockRoot, computeStartSlotAtEpoch(seed.epoch)).blockRoot !== seed.root
  ) {
    throw new RestoreRejected(ForkChoiceRestoreResult.headNotFromSeedState, {seedRoot: seed.root});
  }
  let maxNodeSlot = 0;
  for (const node of snapshot.nodes) maxNodeSlot = Math.max(maxNodeSlot, node.slot);
  if (maxNodeSlot - computeStartSlotAtEpoch(baseEpoch) > MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH) {
    throw new RestoreRejected(ForkChoiceRestoreResult.tooFarToRegen, {baseEpoch, maxNodeSlot});
  }

  // Unfinalized blocks and payloads must still be in the hot DB. Older nodes, kept when the snapshot was taken between
  // archiving and pruning, may only be in the archive, and the head state regen does not replay them.
  const finalizedBlockSlot = snapshot.nodes.find((node) => node.blockRoot === finalized.rootHex)?.slot ?? 0;
  for (const node of snapshot.nodes) {
    // A late payload variant left behind by pruning references an orphan whose data is already deleted
    const isPrunedPayloadVariant = node.parent === undefined && node.parentBlockHash !== null;
    if (node.slot <= finalizedBlockSlot || isPrunedPayloadVariant) continue;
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

  if (seed !== null) {
    let seedBytes: Uint8Array;
    try {
      seedBytes = await store.readSeedState(seed);
    } catch {
      throw new RestoreRejected(ForkChoiceRestoreResult.noSeedState, {seedEpoch: seed.epoch});
    }
    // A full load also adds validators deposited since the anchor to the shared pubkey cache
    const seedState = createBeaconStateView({nativeStateTransition, config, stateBytes: seedBytes});
    if (toRootHex(seedState.hashTreeRoot()) !== seed.stateRoot) {
      throw new RestoreRejected(ForkChoiceRestoreResult.seedStateMismatch, {seedEpoch: seed.epoch});
    }
    return {snapshot, seedState};
  }

  if (anchorRootHex === finalized.rootHex) return {snapshot, seedState: null};
  return {snapshot, seedState: await replayToFinalizedState(db, anchorState, finalized, logger)};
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
    try {
      state = state.stateTransition(
        {block},
        {
          // Replaying finalized blocks, assume valid and available
          executionPayloadStatus: ExecutionPayloadStatus.valid,
          dataAvailabilityStatus: DataAvailabilityStatus.Available,
          verifyStateRoot: false,
          verifyProposer: false,
          verifySignatures: false,
          // The anchor state keeps its caches, it is still used by the chain
          dontTransferCache: i === 0,
        },
        {}
      );
    } catch (e) {
      throw new RestoreRejected(ForkChoiceRestoreResult.replayFailed, {
        slot: block.message.slot,
        error: (e as Error).message,
      });
    }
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
