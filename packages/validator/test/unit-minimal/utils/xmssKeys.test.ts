import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {LevelDbController} from "@lodestar/db/controller/level";
import {VrfTree, vrfVerify} from "@lodestar/native/vrf";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {Bucket} from "../../../src/buckets.js";
import {XmssKeyCacheRepository} from "../../../src/repositories/xmssKeyCacheRepository.js";
import {PqKeyFile, vrfStateRecordSize, xmssCacheRecordSize} from "../../../src/util/pqKeyFiles.js";
import {XmssKeyRanges, XmssKeySource, buildXmssSigners} from "../../../src/util/xmssKeys.js";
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

  describe("key files of the genesis tool", () => {
    // The fewest slots whose VRF trees load from a VRF state file
    const fileRanges: XmssKeyRanges = {...ranges, vrfSlots: {first: 0, last: 2 ** 18}};

    const memoryFile = (records: Record<number, Uint8Array>): PqKeyFile => ({
      read: async (account, size) => {
        expect(records[account]?.length ?? size, `size of record ${account}`).toBe(size);
        return records[account] ?? null;
      },
      close: async () => {},
    });

    async function genesisToolRecords(source: XmssKeySource): Promise<{xmss: Uint8Array; vrf: Uint8Array}> {
      const key = await XmssSecretKey.generate(source.xmssSeed, 0, 63);
      const tree = await VrfTree.build(source.vrfSeed, fileRanges.vrfSlots.first, fileRanges.vrfSlots.last);
      return {xmss: key.toCache(), vrf: Buffer.concat([tree.root(), tree.toCache()])};
    }

    it("loads the keys of an account from them, then the XMSS key from the cache", async () => {
      const expected = await XmssSecretKey.generate(sources[0].xmssSeed, 0, 63);
      const source = {...sources[0], xmssPubkey: expected.publicKey(), account: 2};
      const {xmss, vrf} = await genesisToolRecords(source);
      expect(xmss.length).toBe(xmssCacheRecordSize(fileRanges.xmssLeaves));
      expect(vrf.length).toBe(vrfStateRecordSize(fileRanges.vrfSlots));
      const files = {xmssCache: memoryFile({2: xmss}), vrfState: memoryFile({2: vrf})};

      const logger = getMockedLogger();
      const [loaded] = await buildXmssSigners([source], fileRanges, {db, logger, files});
      const [reloaded] = await buildXmssSigners([source], fileRanges, {db, logger, files});

      expect(logger.info.mock.calls.map(([, ctx]) => ctx)).toEqual([
        expect.objectContaining({cached: 0, xmssFromFile: 1, vrfFromFile: 1}),
        expect.objectContaining({cached: 1, xmssFromFile: 0, vrfFromFile: 1}),
      ]);
      const tree = await VrfTree.build(source.vrfSeed, fileRanges.vrfSlots.first, fileRanges.vrfSlots.last);
      for (const signer of [loaded, reloaded]) {
        expect(signer.xmssKey.publicKey()).toEqual(expected.publicKey());
        expect(signer.vrfTree.root()).toEqual(tree.root());
        expect(signer.vrfTree.proof(2 ** 18)).toEqual(tree.proof(2 ** 18));
      }
    });

    it("refuses an account without records or with those of another account", async () => {
      const source = {...sources[0], account: 2};
      const ownRecords = await genesisToolRecords(source);
      const otherRecords = await genesisToolRecords(sources[1]);
      const xmssPubkey = (await XmssSecretKey.generate(source.xmssSeed, 0, 63)).publicKey();
      const build = (xmss: Uint8Array | undefined, vrf: Uint8Array | undefined) =>
        buildXmssSigners([{...source, xmssPubkey}], fileRanges, {
          db,
          logger: getMockedLogger(),
          files: {
            xmssCache: memoryFile(xmss ? {2: xmss} : {}),
            vrfState: memoryFile(vrf ? {2: vrf} : {}),
          },
        });

      await expect(build(undefined, ownRecords.vrf)).rejects.toThrow(
        "the XMSS key cache file has no record of account 2"
      );
      await expect(build(otherRecords.xmss, ownRecords.vrf)).rejects.toThrow("is not of its key");
      await expect(build(ownRecords.xmss, undefined)).rejects.toThrow("the VRF state file has no record of account 2");
      await expect(build(ownRecords.xmss, otherRecords.vrf)).rejects.toThrow("is not of its tree");
    });
  });
});
