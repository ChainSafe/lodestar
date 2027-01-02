import {mkdtemp, readdir, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {datastoreKeyToCheckpoint, datastoreKeyToStateRoot} from "../../../../src/chain/stateCache/datastore/db.js";
import {FileCPStateDatastore} from "../../../../src/chain/stateCache/datastore/file.js";

describe("FileCPStateDatastore", () => {
  const checkpoint = {epoch: 1, root: Buffer.alloc(32, 1)};
  const stateRoot = Buffer.alloc(32, 2);
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "lodestar-cp-state-datastore-"));
  });

  afterEach(async () => {
    await rm(dataDir, {recursive: true, force: true});
  });

  it("ignores and removes the partial file of an interrupted write", async () => {
    const datastore = new FileCPStateDatastore(dataDir);
    const key = await datastore.write(checkpoint, stateRoot, new Uint8Array([1]));
    const dir = path.join(dataDir, "checkpoint_states");
    const [fileName] = await readdir(dir);
    await writeFile(path.join(dir, `${fileName}.part-1`), new Uint8Array([2]));

    expect(await datastore.readKeys()).toEqual([key]);
    await datastore.init();

    expect(await readdir(dir)).toEqual([fileName]);
    expect(new Uint8Array((await datastore.read(key)) ?? [])).toEqual(new Uint8Array([1]));
  });

  it("lists the files of older versions, which have no state root", async () => {
    const datastore = new FileCPStateDatastore(dataDir);
    const key = await datastore.write(checkpoint, stateRoot, new Uint8Array([1]));
    const oldKey = ssz.phase0.Checkpoint.serialize(checkpoint);
    await writeFile(path.join(dataDir, "checkpoint_states", toHex(oldKey)), new Uint8Array([2]));

    const keys = await datastore.readKeys();

    expect(keys.map(toHex).sort()).toEqual([toHex(key), toHex(oldKey)].sort());
    for (const key of keys) {
      expect(ssz.phase0.Checkpoint.equals(datastoreKeyToCheckpoint(key), checkpoint), toHex(key)).toBe(true);
    }
    expect(datastoreKeyToStateRoot(key)).toEqual(new Uint8Array(stateRoot));
    expect(datastoreKeyToStateRoot(oldKey)).toBeNull();
  });
});
