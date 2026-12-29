import {CheckpointWithHex, ForkChoice, encodeForkChoiceSnapshot} from "@lodestar/fork-choice";
import {ACTIVE_PRESET, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, computeEpochAtSlot, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex} from "@lodestar/types";
import {Logger, toRootHex} from "@lodestar/utils";
import {Metrics} from "../../metrics/index.js";
import {AllocSource, BufferPool} from "../../util/bufferPool.js";
import {MAX_EPOCH_TO_PROCESS} from "../regen/regen.js";
import {serializeState} from "../serializeState.js";
import {CheckpointStateCache} from "../stateCache/types.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore, SeedStateRef, hashSeedStateBytes} from "./snapshotStore.js";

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
  bufferPool: BufferPool | null;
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
   * finalized checkpoint of the written snapshot, or null when the write was skipped: another write is running and
   * `skipIfBusy` is set, the imported data could not be made durable, the clock is before genesis, or the head is too
   * far from finality and no cached checkpoint is close enough to replay the head on restart.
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
    if (seed === null) {
      // The next start could not rebuild the head state, keep the snapshots already on disk
      logger.debug("Skipped persisting fork choice without a seed state", {reason, slot: snapshot.currentSlot});
      return null;
    }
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

    let seedState: SeedStateRef | null = null;
    if (seed !== undefined) {
      const written = this.seedStates.find((s) => s?.epoch === seed.epoch && s.root === seed.root);
      seedState =
        written && (await store.hasSeedState(written))
          ? written
          : await serializeState(
              seed.state,
              AllocSource.FORK_CHOICE_SEED_STATE,
              async (bytes) => {
                await store.writeSeedState(seed, bytes);
                return {epoch: seed.epoch, root: seed.root, bytesHash: hashSeedStateBytes(bytes)};
              },
              this.modules.bufferPool
            );
    }
    const meta: ForkChoiceSnapshotMeta = {
      generation,
      createdAtSlot: snapshot.currentSlot,
      genesisValidatorsRoot: toRootHex(this.modules.genesisValidatorsRoot),
      preset: ACTIVE_PRESET,
      seedState,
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
      seedEpoch: seedState?.epoch ?? null,
    });
    return snapshot.finalized;
  }

  /**
   * The newest in-memory checkpoint state on the head chain when the head is too far from finality to replay from
   * there: undefined when not needed, null when no cached checkpoint is within the restore replay limit
   */
  private selectSeedState(
    forkChoice: ForkChoice
  ): {epoch: Epoch; root: RootHex; state: IBeaconStateView} | null | undefined {
    const head = forkChoice.getHead();
    const finalizedEpoch = forkChoice.getFinalizedCheckpoint().epoch;
    if (head.slot - computeStartSlotAtEpoch(finalizedEpoch) <= SEED_STATE_MIN_SLOTS_FROM_FINALIZED) return undefined;

    for (let epoch = computeEpochAtSlot(head.slot); epoch > finalizedEpoch; epoch--) {
      const checkpointSlot = computeStartSlotAtEpoch(epoch);
      if (head.slot - checkpointSlot > MAX_EPOCH_TO_PROCESS * SLOTS_PER_EPOCH) break;
      const checkpointBlock = forkChoice.getAncestor(head.blockRoot, checkpointSlot);
      const state = this.modules.checkpointStateCache.get({rootHex: checkpointBlock.blockRoot, epoch});
      if (state !== null) return {epoch, root: checkpointBlock.blockRoot, state};
    }
    return null;
  }
}
