import {CheckpointWithHex, ForkChoice, encodeForkChoiceSnapshot} from "@lodestar/fork-choice";
import {ACTIVE_PRESET, SLOTS_PER_EPOCH} from "@lodestar/params";
import {computeEpochAtSlot, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Logger, toRootHex} from "@lodestar/utils";
import {Metrics} from "../../metrics/index.js";
import {MAX_EPOCH_TO_PROCESS} from "../regen/regen.js";
import {CheckpointStateCache} from "../stateCache/types.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore, SeedStateRef} from "./snapshotStore.js";

export enum PersistForkChoiceReason {
  shutdown = "shutdown",
  finalized = "finalized",
  nonFinality = "non_finality",
}

/**
 * On restart the head state is regenerated from the snapshot's finalized state, and regen replays at most
 * MAX_EPOCH_TO_PROCESS epochs of blocks. Further from finality, a checkpoint state on the head chain is written next
 * to the snapshot to start from instead. Two epochs of margin cover the head moving on while ticking to the clock.
 */
const SEED_STATE_MIN_SLOTS_FROM_FINALIZED = (MAX_EPOCH_TO_PROCESS - 2) * SLOTS_PER_EPOCH;

type ForkChoicePersisterModules = {
  store: ForkChoiceSnapshotStore;
  checkpointStateCache: CheckpointStateCache;
  genesisValidatorsRoot: Uint8Array;
  logger: Logger;
  metrics: Metrics | null;
};

/**
 * Writes fork choice snapshots one at a time, each with a higher generation than any snapshot already on disk.
 */
export class ForkChoicePersister {
  private generation: number | null = null;
  private lastWrite: Promise<unknown> = Promise.resolve();
  private pendingWrites = 0;
  /** Seed states referenced by the snapshots in both slot files, the only ones kept on disk */
  private seedStates: (SeedStateRef | null)[] = [null, null];

  constructor(private readonly modules: ForkChoicePersisterModules) {}

  /**
   * Capture and write a snapshot. `awaitDurable` must resolve true once every block and payload imported so far is in
   * the hot DB; it runs after the capture, so the snapshot never references data that is not on disk. Returns the
   * finalized checkpoint of the written snapshot, or null when the write was skipped, either because another write is
   * running and `skipIfBusy` is set, the imported data could not be made durable, or the clock is before genesis.
   */
  async persist(
    forkChoice: ForkChoice,
    reason: PersistForkChoiceReason,
    awaitDurable: () => Promise<boolean>,
    skipIfBusy = false
  ): Promise<CheckpointWithHex | null> {
    if (skipIfBusy && this.pendingWrites > 0) return null;
    // Writes run one after another, each one reads the generation and seed states left by the previous one
    this.pendingWrites++;
    const write = this.lastWrite.then(() => this.write(forkChoice, reason, awaitDurable));
    this.lastWrite = write.catch(() => {});
    try {
      return await write;
    } finally {
      this.pendingWrites--;
    }
  }

  private async write(
    forkChoice: ForkChoice,
    reason: PersistForkChoiceReason,
    awaitDurable: () => Promise<boolean>
  ): Promise<CheckpointWithHex | null> {
    const {store, logger, metrics} = this.modules;

    if (forkChoice.getTime() < 0) return null;
    // Capture fork choice and pick the seed state synchronously, so both belong to the same view
    const snapshot = forkChoice.captureSnapshot();
    const seed = this.selectSeedState(forkChoice);
    if (!(await awaitDurable())) return null;
    const timer = metrics?.forkChoiceSnapshot.writeDuration.startTimer({reason});

    if (this.generation === null) {
      const {snapshots} = await store.readAll();
      this.generation = snapshots[0]?.meta.generation ?? 0;
      this.seedStates = [0, 1].map(
        (slot) => snapshots.find((s) => s.meta.generation % 2 === slot)?.meta.seedState ?? null
      );
    }
    const generation = this.generation + 1;
    const snapshotBytes = encodeForkChoiceSnapshot(snapshot);

    if (seed !== null && !this.seedStates.some((s) => s?.epoch === seed.ref.epoch && s.root === seed.ref.root)) {
      await store.writeSeedState(seed.ref, seed.serialize());
    }
    const meta: ForkChoiceSnapshotMeta = {
      generation,
      createdAtSlot: snapshot.currentSlot,
      genesisValidatorsRoot: toRootHex(this.modules.genesisValidatorsRoot),
      preset: ACTIVE_PRESET,
      seedState: seed?.ref ?? null,
    };
    const size = await store.write(meta, snapshotBytes);
    // Only once written, so a failed write is retried into the same slot instead of overwriting the newest one
    this.generation = generation;
    this.seedStates[generation % 2] = meta.seedState;
    await store.pruneSeedStates(this.seedStates.filter((s) => s !== null));

    timer?.();
    metrics?.forkChoiceSnapshot.sizeBytes.set(size);
    logger.verbose("Persisted fork choice", {
      reason,
      generation,
      slot: snapshot.currentSlot,
      nodes: snapshot.nodes.length,
      sizeBytes: size,
      seedEpoch: seed?.ref.epoch ?? null,
    });
    return snapshot.finalized;
  }

  /** The newest in-memory checkpoint state on the head chain, when the head is too far from finality to regen */
  private selectSeedState(forkChoice: ForkChoice): {ref: SeedStateRef; serialize: () => Uint8Array} | null {
    const head = forkChoice.getHead();
    const finalizedSlot = computeStartSlotAtEpoch(forkChoice.getFinalizedCheckpoint().epoch);
    if (head.slot - finalizedSlot <= SEED_STATE_MIN_SLOTS_FROM_FINALIZED) return null;

    const finalizedEpoch = forkChoice.getFinalizedCheckpoint().epoch;
    for (let epoch = computeEpochAtSlot(head.slot); epoch > finalizedEpoch; epoch--) {
      const checkpointBlock = forkChoice.getAncestor(head.blockRoot, computeStartSlotAtEpoch(epoch));
      const state = this.modules.checkpointStateCache.get({rootHex: checkpointBlock.blockRoot, epoch});
      if (state === null) continue;
      return {
        ref: {epoch, root: checkpointBlock.blockRoot, stateRoot: toRootHex(state.hashTreeRoot())},
        serialize: () => state.serialize(),
      };
    }
    return null;
  }
}
