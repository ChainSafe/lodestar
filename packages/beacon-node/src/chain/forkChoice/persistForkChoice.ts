import {CheckpointWithHex, ForkChoice, encodeForkChoiceSnapshot} from "@lodestar/fork-choice";
import {ACTIVE_PRESET} from "@lodestar/params";
import {Logger, toRootHex} from "@lodestar/utils";
import {Metrics} from "../../metrics/index.js";
import {ForkChoiceSnapshotMeta, ForkChoiceSnapshotStore} from "./snapshotStore.js";

export enum PersistForkChoiceReason {
  shutdown = "shutdown",
  finalized = "finalized",
  nonFinality = "non_finality",
  /** The chain advanced past a restored fork choice */
  restored = "restored",
}

type ForkChoicePersisterModules = {
  store: ForkChoiceSnapshotStore;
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

  constructor(private readonly modules: ForkChoicePersisterModules) {}

  /**
   * Capture and write a snapshot. `awaitDurable` must resolve true once every block and payload imported so far is in
   * the hot DB; it runs after the capture, so the snapshot never references data that is not on disk. Returns the
   * finalized checkpoint of the written snapshot, or null when the write was skipped: another write is running and
   * `skipIfBusy` is set, the imported data could not be made durable, or the clock is before genesis.
   */
  async persist(
    forkChoice: ForkChoice,
    reason: PersistForkChoiceReason,
    awaitDurable: () => Promise<boolean>,
    skipIfBusy = false
  ): Promise<CheckpointWithHex | null> {
    if (skipIfBusy && this.pendingWrites > 0) return null;
    // Writes run one after another, each one reads the generation left by the previous one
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
    const snapshot = forkChoice.captureSnapshot();
    if (!(await awaitDurable())) return null;
    const timer = metrics?.forkChoiceSnapshot.writeDuration.startTimer({reason});

    if (this.generation === null) {
      const {snapshots} = await store.readAll();
      this.generation = snapshots[0]?.meta.generation ?? 0;
    }
    const generation = this.generation + 1;
    const snapshotBytes = encodeForkChoiceSnapshot(snapshot);

    const meta: ForkChoiceSnapshotMeta = {
      generation,
      createdAtSlot: snapshot.currentSlot,
      genesisValidatorsRoot: toRootHex(this.modules.genesisValidatorsRoot),
      preset: ACTIVE_PRESET,
    };
    const size = await store.write(meta, snapshotBytes);
    // Only once written, so a failed write is retried into the same slot instead of overwriting the newest one
    this.generation = generation;

    timer?.();
    metrics?.forkChoiceSnapshot.sizeBytes.set(size);
    logger.verbose("Persisted fork choice", {
      reason,
      generation,
      slot: snapshot.currentSlot,
      nodes: snapshot.nodes.length,
      sizeBytes: size,
    });
    return snapshot.finalized;
  }
}
