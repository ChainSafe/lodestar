import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {LevelDbController} from "@lodestar/db/controller/level";
import {vrfVerify} from "@lodestar/native/vrf";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {Bucket} from "../../../src/buckets.js";
import {XmssKeyCacheRepository} from "../../../src/repositories/xmssKeyCacheRepository.js";
import {XmssKeyRanges, buildXmssSigners} from "../../../src/util/xmssKeys.js";
import {getMockedLogger, testLogger} from "../../utils/logger.js";

describe("XMSS keys", () => {
  const ranges: XmssKeyRanges = {xmssLeaves: {first: 0, last: 63}, vrfSlots: {first: 0, last: 255}};
  const sources = [1, 2, 3].map((i) => ({
    name: `account ${i}`,
    xmssSeed: new Uint8Array(32).fill(i),
    vrfSeed: new Uint8Array(32).fill(0x10 + i),
  }));
  let dbLocation: string;
  let db: LevelDbController;

  beforeEach(async () => {
    dbLocation = fs.mkdtempSync(path.join(os.tmpdir(), "lodestar-xmss-keys-"));
    db = await LevelDbController.create({name: dbLocation}, {logger: testLogger()});
  });

  afterEach(async () => {
    await db.close();
    fs.rmSync(dbLocation, {recursive: true, force: true});
  });

  it("builds the keys of the sources, then loads them from the cache", async () => {
    const logger = getMockedLogger();
    const built = await buildXmssSigners(sources, ranges, {db, logger});
    const loaded = await buildXmssSigners(sources, ranges, {db, logger});

    expect(logger.info.mock.calls.map(([, ctx]) => (ctx as {cached: number}).cached)).toEqual([0, 3]);
    for (let i = 0; i < sources.length; i++) {
      const expected = await XmssSecretKey.generate(sources[i].xmssSeed, 0, 63);
      expect(built[i].xmssKey.publicKey(), `public key of source ${i}`).toEqual(expected.publicKey());
      expect(loaded[i].xmssKey.publicKey(), `cached public key of source ${i}`).toEqual(expected.publicKey());
      expect(loaded[i].xmssKey.lastLeaf()).toBe(63);
      expect(vrfVerify(loaded[i].vrfTree.root(), 255, loaded[i].vrfTree.proof(255))).toBe(true);
    }
  });

  it("generates a key again for other leaves", async () => {
    const [built] = await buildXmssSigners(sources.slice(0, 1), ranges, {db, logger: getMockedLogger()});
    const other = {...ranges, xmssLeaves: {first: 0, last: 31}};
    const [rebuilt] = await buildXmssSigners(sources.slice(0, 1), other, {db, logger: getMockedLogger()});
    expect(rebuilt.xmssKey.lastLeaf()).toBe(31);
    expect(rebuilt.xmssKey.publicKey()).not.toEqual(built.xmssKey.publicKey());
  });

  it("ignores a cache entry that was tampered with or written for another seed", async () => {
    const cache = new XmssKeyCacheRepository(db);
    const key = await XmssSecretKey.generate(sources[0].xmssSeed, 0, 63);
    await cache.put(sources[0].xmssSeed, key);
    expect(await cache.get(sources[0].xmssSeed, ranges.xmssLeaves)).not.toBeNull();
    expect(await cache.get(sources[1].xmssSeed, ranges.xmssLeaves)).toBeNull();

    const [entry] = await db.entries({bucketId: "xmssKeyCache"});
    expect(entry.key[0]).toBe(Bucket.xmssKeyCache);
    const tampered = Uint8Array.from(entry.value);
    tampered[0] ^= 1;
    await db.put(entry.key, tampered);
    expect(await cache.get(sources[0].xmssSeed, ranges.xmssLeaves)).toBeNull();
  });

  it("refuses a key whose public key is not the claimed one", async () => {
    const source = {...sources[0], xmssPubkey: new Uint8Array(XMSS_PUBKEY_SIZE)};
    await expect(buildXmssSigners([source], ranges, {db, logger: getMockedLogger()})).rejects.toThrow(
      "account 1: the key over leaves 0:63 has public key"
    );
  });

  it("builds the VRF trees over the slots of the network", async () => {
    const vrfSlots = {first: 100, last: 1000};
    const [signer] = await buildXmssSigners(
      sources.slice(0, 1),
      {...ranges, vrfSlots},
      {db, logger: getMockedLogger()}
    );
    expect(signer.vrfTree.firstSlot()).toBe(100);
    expect(vrfVerify(signer.vrfTree.root(), 1000, signer.vrfTree.proof(1000))).toBe(true);
    expect(() => signer.vrfTree.proof(99)).toThrow();
  });
});
