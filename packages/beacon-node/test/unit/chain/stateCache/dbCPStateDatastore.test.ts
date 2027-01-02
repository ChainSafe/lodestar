import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {config} from "@lodestar/config/default";
import {ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {DbCPStateDatastore, datastoreKeyToStateRoot} from "../../../../src/chain/stateCache/datastore/db.js";
import {BeaconDb} from "../../../../src/db/index.js";
import {startIsolatedTmpBeaconDb} from "../../../utils/db.js";

describe("DbCPStateDatastore", () => {
  let db: BeaconDb;
  let closeDb: () => Promise<void>;

  beforeEach(async () => {
    ({db, close: closeDb} = await startIsolatedTmpBeaconDb(config, "lodestar-db-cp-state-datastore-"));
  });

  afterEach(async () => {
    await closeDb();
  });

  it("lists and removes the states of older versions too, which have no state root", async () => {
    const datastore = new DbCPStateDatastore(db);
    const checkpoint = {epoch: 1, root: Buffer.alloc(32, 1)};
    const stateRoot = new Uint8Array(32).fill(2);
    const key = await datastore.write(checkpoint, stateRoot, new Uint8Array([1]));
    const oldKey = ssz.phase0.Checkpoint.serialize(checkpoint);
    await db.checkpointState.putBinary(oldKey, new Uint8Array([2]));

    expect((await datastore.readKeys()).map(toHex).sort()).toEqual([toHex(key), toHex(oldKey)].sort());
    expect(datastoreKeyToStateRoot(key)).toEqual(stateRoot);

    await datastore.remove(oldKey);
    expect((await datastore.readKeys()).map(toHex)).toEqual([toHex(key)]);
    expect(Array.from((await datastore.read(key)) ?? [])).toEqual([1]);
  });
});
