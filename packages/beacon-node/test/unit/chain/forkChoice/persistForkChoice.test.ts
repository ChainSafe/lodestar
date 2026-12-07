import {mkdtemp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {ForkChoice, ForkChoiceSnapshot} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {toHex} from "@lodestar/utils";
import {ForkChoicePersister, PersistForkChoiceReason} from "../../../../src/chain/forkChoice/persistForkChoice.js";
import {ForkChoiceSnapshotStore} from "../../../../src/chain/forkChoice/snapshotStore.js";
import {CheckpointStateCache} from "../../../../src/chain/stateCache/types.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("ForkChoicePersister", () => {
  const root = toHex(Buffer.alloc(32, 0xa));
  const checkpoint = {epoch: 0, root: Buffer.alloc(32, 0xa), rootHex: root};
  let dataDir: string;
  let store: ForkChoiceSnapshotStore;
  let persister: ForkChoicePersister;
  let captures: number;

  const forkChoice = {
    captureSnapshot: (): ForkChoiceSnapshot => {
      captures++;
      return {
        currentSlot: captures,
        justified: {checkpoint, balances: new Uint16Array([32])},
        unrealizedJustified: {checkpoint, balances: new Uint16Array([32])},
        finalized: checkpoint,
        unrealizedFinalized: checkpoint,
        equivocatingIndices: [],
        nodes: [{...generateProtoBlock({blockRoot: root}), parent: undefined}],
        ptcVotes: [],
        voteNextIndices: Uint32Array.of(0),
        voteNextSlots: Uint32Array.of(0),
      };
    },
    getHead: () => generateProtoBlock({blockRoot: root}),
    getFinalizedCheckpoint: () => checkpoint,
  } as unknown as ForkChoice;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "lodestar-persist-fork-choice-"));
    store = new ForkChoiceSnapshotStore(dataDir);
    captures = 0;
    persister = new ForkChoicePersister({
      store,
      checkpointStateCache: {} as CheckpointStateCache,
      genesisValidatorsRoot: Buffer.alloc(32, 1),
      logger: testLogger(),
      metrics: null,
    });
  });

  afterEach(async () => {
    await rm(dataDir, {recursive: true, force: true});
  });

  const durable = async (): Promise<boolean> => true;

  it("serializes overlapping writes into increasing generations, captured in call order", async () => {
    await Promise.all([
      persister.persist(forkChoice, PersistForkChoiceReason.finalized, durable),
      persister.persist(forkChoice, PersistForkChoiceReason.finalized, durable),
      persister.persist(forkChoice, PersistForkChoiceReason.shutdown, durable),
    ]);

    const {snapshots} = await store.readAll();
    expect(snapshots.map((s) => [s.meta.generation, s.meta.createdAtSlot])).toEqual([
      [3, 3],
      [2, 2],
    ]);
  });

  it("continues the generation of the snapshots already on disk", async () => {
    await persister.persist(forkChoice, PersistForkChoiceReason.finalized, durable);
    const restarted = new ForkChoicePersister({
      store,
      checkpointStateCache: {} as CheckpointStateCache,
      genesisValidatorsRoot: Buffer.alloc(32, 1),
      logger: testLogger(),
      metrics: null,
    });
    await restarted.persist(forkChoice, PersistForkChoiceReason.shutdown, durable);

    expect((await store.readAll()).snapshots.map((s) => s.meta.generation)).toEqual([2, 1]);
  });

  it("skips when busy if asked, and does not write data that could not be made durable", async () => {
    const first = persister.persist(forkChoice, PersistForkChoiceReason.finalized, durable);
    expect(await persister.persist(forkChoice, PersistForkChoiceReason.nonFinality, durable, true)).toBe(false);
    expect(await first).toBe(true);

    expect(await persister.persist(forkChoice, PersistForkChoiceReason.shutdown, async () => false)).toBe(false);
    expect((await store.readAll()).snapshots.map((s) => s.meta.generation)).toEqual([1]);
  });
});
