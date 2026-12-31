import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {encodeKey} from "@lodestar/db";
import {LevelDbController} from "@lodestar/db/controller/level";
import {XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {XmssLeafErrorCode, XmssLeafStore, prepareXmssLeafRecords} from "../../../src/slashingProtection/xmssLeaf.js";
import {testLogger} from "../../utils/logger.js";

describe("XmssLeafStore", () => {
  const pubkeyA = new Uint8Array(XMSS_PUBKEY_SIZE).fill(0xaa);
  const pubkeyB = new Uint8Array(XMSS_PUBKEY_SIZE).fill(0xbb);
  let dbLocation: string;
  let db: LevelDbController;
  let store: XmssLeafStore;

  beforeEach(async () => {
    dbLocation = fs.mkdtempSync(path.join(os.tmpdir(), "lodestar-xmss-leaf-"));
    db = await LevelDbController.create({name: dbLocation}, {logger: testLogger()});
    store = new XmssLeafStore(db);
  });

  afterEach(async () => {
    await db.close();
    fs.rmSync(dbLocation, {recursive: true, force: true});
  });

  it("refuses a key without a record", async () => {
    await expect(store.nextLeaf(pubkeyA, 0, 10)).rejects.toSatisfy(
      (e: {type: {code: string}}) => e.type.code === XmssLeafErrorCode.NO_RECORD
    );
  });

  it("starts after the first leaf of the key, which signs its proof of possession", async () => {
    await store.initialize(pubkeyA);
    await store.initialize(pubkeyB);
    expect(await store.nextLeaf(pubkeyA, 0, 10)).toBe(1);
    expect(await store.nextLeaf(pubkeyA, 0, 10)).toBe(2);
    expect(await store.nextLeaf(pubkeyB, 5, 10)).toBe(6);
    expect(await store.nextLeaf(pubkeyB, 5, 10)).toBe(7);
  });

  it("continues from the persisted leaf after a restart", async () => {
    await store.initialize(pubkeyA);
    await store.nextLeaf(pubkeyA, 0, 10);
    await store.nextLeaf(pubkeyA, 0, 10);

    const restarted = new XmssLeafStore(db);
    await restarted.initialize(pubkeyA);
    expect(await restarted.nextLeaf(pubkeyA, 0, 10)).toBe(3);
  });

  it("continues from a record in the legacy bucket, even when initializing", async () => {
    await db.put(encodeKey(26, pubkeyA), ssz.UintNum64.serialize(7));

    expect(await prepareXmssLeafRecords(store, [pubkeyA], true)).toEqual({initialized: 0});
    expect(await store.nextLeaf(pubkeyA, 0, 10)).toBe(8);
    expect(await new XmssLeafStore(db).nextLeaf(pubkeyA, 0, 10)).toBe(9);
  });

  it("hands out each leaf once to concurrent requests", async () => {
    await store.initialize(pubkeyA);
    const leaves = await Promise.all(Array.from({length: 20}, () => store.nextLeaf(pubkeyA, 0, 100)));
    expect(new Set(leaves).size).toBe(20);
    expect(Math.max(...leaves)).toBe(20);
  });

  it("refuses past the last leaf without using it", async () => {
    await store.initialize(pubkeyA);
    expect(await store.nextLeaf(pubkeyA, 0, 2)).toBe(1);
    expect(await store.nextLeaf(pubkeyA, 0, 2)).toBe(2);
    for (let i = 0; i < 2; i++) {
      await expect(store.nextLeaf(pubkeyA, 0, 2)).rejects.toSatisfy(
        (e: {type: {code: string}}) => e.type.code === XmssLeafErrorCode.EXHAUSTED
      );
    }
    expect(await store.nextLeaf(pubkeyA, 0, 3)).toBe(3);
  });

  it("refuses to start for keys without a record unless initialized", async () => {
    await store.initialize(pubkeyA);
    await store.nextLeaf(pubkeyA, 0, 10);

    await expect(prepareXmssLeafRecords(store, [pubkeyA, pubkeyB], false)).rejects.toThrow("1 XMSS keys");
    expect(await store.hasRecord(pubkeyB)).toBe(false);

    expect(await prepareXmssLeafRecords(store, [pubkeyA, pubkeyB], true)).toEqual({initialized: 1});
    expect(await store.nextLeaf(pubkeyA, 0, 10)).toBe(2);
    expect(await store.nextLeaf(pubkeyB, 0, 10)).toBe(1);
  });

  it("skips to the minimum leaf but never back", async () => {
    await store.initialize(pubkeyA);
    await prepareXmssLeafRecords(store, [pubkeyA, pubkeyB], true, 50);
    expect(await store.nextLeaf(pubkeyA, 0, 100)).toBe(50);
    expect(await store.nextLeaf(pubkeyB, 0, 100)).toBe(50);

    await prepareXmssLeafRecords(store, [pubkeyA], false, 20);
    expect(await store.nextLeaf(pubkeyA, 0, 100)).toBe(51);
  });
});
