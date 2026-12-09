import {mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {toHex} from "@lodestar/utils";
import {
  ForkChoiceSnapshotFileError,
  ForkChoiceSnapshotMeta,
  ForkChoiceSnapshotStore,
} from "../../../../src/chain/forkChoice/snapshotStore.js";

describe("ForkChoiceSnapshotStore", () => {
  let dataDir: string;
  let store: ForkChoiceSnapshotStore;
  const meta = (generation: number, seedEpoch: number | null = null): ForkChoiceSnapshotMeta => ({
    generation,
    createdAtSlot: 100 + generation,
    genesisValidatorsRoot: toHex(Buffer.alloc(32, 1)),
    preset: "minimal",
    seedState:
      seedEpoch === null
        ? null
        : {epoch: seedEpoch, root: toHex(Buffer.alloc(32, seedEpoch)), bytesHash: toHex(Buffer.alloc(32, 9))},
  });

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "lodestar-fork-choice-snapshot-"));
    store = new ForkChoiceSnapshotStore(dataDir);
  });

  afterEach(async () => {
    await rm(dataDir, {recursive: true, force: true});
  });

  it("returns nothing when no snapshot was written", async () => {
    expect(await store.readAll()).toEqual({snapshots: [], errors: []});
  });

  it("reads back both slots, newest generation first", async () => {
    await store.write(meta(1), new Uint8Array([1, 2, 3]));
    await store.write(meta(2, 7), new Uint8Array([4, 5]));
    await store.write(meta(3), new Uint8Array([6]));

    const {snapshots, errors} = await store.readAll();
    expect(errors).toEqual([]);
    expect(snapshots.map((s) => s.meta)).toEqual([meta(3), meta(2, 7)]);
    expect(snapshots.map((s) => Array.from(s.snapshotBytes))).toEqual([[6], [4, 5]]);
  });

  it("keeps the previous generation when the newest slot file is corrupt", async () => {
    await store.write(meta(1), new Uint8Array([1]));
    await store.write(meta(2), new Uint8Array([2]));
    const newest = path.join(dataDir, "fork_choice", "slot_0.ldfc");
    const bytes = await readFile(newest);
    bytes[bytes.length - 1] ^= 0xff;
    await writeFile(newest, bytes);

    const {snapshots, errors} = await store.readAll();
    expect(snapshots.map((s) => s.meta.generation)).toEqual([1]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ForkChoiceSnapshotFileError);
  });

  it("round trips seed states and prunes the unreferenced ones", async () => {
    const seed5 = meta(1, 5).seedState;
    const seed6 = meta(1, 6).seedState;
    if (seed5 === null || seed6 === null) throw Error("seed expected");
    await store.writeSeedState(seed5, new Uint8Array([5]));
    await store.writeSeedState(seed6, new Uint8Array([6]));

    await store.pruneSeedStates([seed6]);
    expect(Array.from(await store.readSeedState(seed6))).toEqual([6]);
    await expect(store.readSeedState(seed5)).rejects.toThrow();
    expect((await readdir(path.join(dataDir, "fork_choice"))).filter((f) => f.startsWith("seed"))).toHaveLength(1);
  });
});
