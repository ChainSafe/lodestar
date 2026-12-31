import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {LevelDbController} from "@lodestar/db/controller/level";
import {VRF_VALUE_SIZE, VrfTree, vrfVerify} from "@lodestar/native/vrf";
import {XmssSecretKey, pqVrfSeed, pqXmssSeed} from "@lodestar/native/xmss";
import {XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {fromHex} from "@lodestar/utils";
import {Bucket} from "../../../src/buckets.js";
import {XmssKeyCacheRepository} from "../../../src/repositories/xmssKeyCacheRepository.js";
import {PqKeyFile, vrfStateRecordSize, xmssCacheSize} from "../../../src/util/pqKeyFiles.js";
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

    expect(logger.info).toHaveBeenCalledWith("Loaded XMSS keys", expect.objectContaining({cached: 0}));
    expect(logger.info).toHaveBeenLastCalledWith("Loaded XMSS keys", expect.objectContaining({cached: 3}));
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

  it("refuses a VRF tree whose root is not the claimed one", async () => {
    const source = {...sources[0], vrfRoot: new Uint8Array(VRF_VALUE_SIZE)};
    await expect(buildXmssSigners([source], ranges, {db, logger: getMockedLogger()})).rejects.toThrow(
      "account 1: the VRF tree over slots 0:255 has root"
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

  describe("caches", () => {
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
      return {
        xmss: Buffer.concat([new Uint8Array([1, 13]), key.toCache()]),
        vrf: Buffer.concat([tree.root(), tree.toCache()]),
      };
    }

    it("loads the keys of an account from the files of the network, then the XMSS key from the database", async () => {
      const expected = await XmssSecretKey.generate(sources[0].xmssSeed, 0, 63);
      const source = {...sources[0], xmssPubkey: expected.publicKey(), account: 2};
      const {xmss, vrf} = await genesisToolRecords(source);
      expect(xmss.length).toBe(xmssCacheSize(fileRanges.xmssLeaves));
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

    it("loads the keys of a keystore from the caches next to it", async () => {
      const {xmss, vrf} = await genesisToolRecords(sources[0]);
      const xmssKey = await XmssSecretKey.generate(sources[0].xmssSeed, 0, 63);
      const source: XmssKeySource = {
        ...sources[0],
        xmssPubkey: xmssKey.publicKey(),
        vrfRoot: vrf.subarray(0, VRF_VALUE_SIZE),
        xmssCachePath: path.join(dbLocation, "key.xmsscache"),
        vrfCachePath: path.join(dbLocation, "key.vrfcache"),
      };
      fs.writeFileSync(path.join(dbLocation, "key.xmsscache"), xmss);
      fs.writeFileSync(
        path.join(dbLocation, "key.vrfcache"),
        Buffer.concat([new Uint8Array([1, 10]), vrf.subarray(VRF_VALUE_SIZE)])
      );

      const logger = getMockedLogger();
      const [signer] = await buildXmssSigners([source], fileRanges, {db, logger});
      expect(signer.xmssKey.publicKey()).toEqual(xmssKey.publicKey());
      expect(signer.vrfTree.proof(5)).toEqual((await VrfTree.build(source.vrfSeed, 0, 2 ** 18)).proof(5));
      expect(logger.info.mock.calls).toEqual([
        ["Loaded XMSS keys", expect.objectContaining({cached: 0, xmssFromFile: 1, vrfFromFile: 1})],
      ]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    // The pruned validator and the level 13 cache of the ERC-8519 test vectors
    it.each([
      {change: "none", cache: "0x010d0000000003000000de475bc0e98c313618e30e17cb34f32e5701ae3e", loads: true},
      {change: "level", cache: "0x010a0000000003000000de475bc0e98c313618e30e17cb34f32e5701ae3e", loads: false},
      {change: "first leaf", cache: "0x010d0100000003000000de475bc0e98c313618e30e17cb34f32e5701ae3e", loads: false},
      {change: "last leaf", cache: "0x010d0000000007000000de475bc0e98c313618e30e17cb34f32e5701ae3e", loads: false},
      {change: "node", cache: "0x010d0000000003000000df475bc0e98c313618e30e17cb34f32e5701ae3e", loads: false},
      {change: "length", cache: "0x010d0000000003000000de475bc0e98c313618e30e17cb34f32e5701ae", loads: false},
    ])("uses the XMSS cache of ERC-8519 only if it is valid, change: $change", async ({cache, loads}) => {
      const accountSeed = new Uint8Array(32).fill(0x11);
      const source: XmssKeySource = {
        name: "pruned validator",
        xmssSeed: pqXmssSeed(accountSeed),
        vrfSeed: pqVrfSeed(accountSeed),
        xmssPubkey: fromHex("0xe286c0b665d14c236e86e5bb44eecb2d059c40fb31264802dba2ecbe51cb73385e36bc95a8d91b54"),
        vrfRoot: fromHex("0x365fafdde7525be731d78ac0bfdafb8cb593515d31a6052319eda46c5613efdb41fd9cb5c8cf4654"),
        xmssCachePath: path.join(dbLocation, "pruned.xmsscache"),
      };
      fs.writeFileSync(path.join(dbLocation, "pruned.xmsscache"), fromHex(cache));
      const logger = getMockedLogger();
      const prunedRanges = {xmssLeaves: {first: 0, last: 3}, vrfSlots: {first: 0, last: 7}};
      const [signer] = await buildXmssSigners([source], prunedRanges, {db, logger});
      expect(signer.xmssKey.publicKey()).toEqual(source.xmssPubkey);
      expect(logger.info).toHaveBeenLastCalledWith(
        "Loaded XMSS keys",
        expect.objectContaining({xmssFromFile: loads ? 1 : 0})
      );
      expect(logger.warn).toHaveBeenCalledTimes(loads ? 0 : 1);
    });

    it("builds the keys of an account without usable records", async () => {
      const xmssKey = await XmssSecretKey.generate(sources[0].xmssSeed, 0, 63);
      const {vrfSlots} = fileRanges;
      const vrfTree = await VrfTree.build(sources[0].vrfSeed, vrfSlots.first, vrfSlots.last);
      const source = {...sources[0], xmssPubkey: xmssKey.publicKey(), vrfRoot: vrfTree.root(), account: 2};
      const other = await genesisToolRecords(sources[1]);
      const unreadable: PqKeyFile = {read: () => Promise.reject(Error("connection refused")), close: async () => {}};

      for (const files of [
        {xmssCache: memoryFile({}), vrfState: memoryFile({})},
        {xmssCache: memoryFile({2: other.xmss}), vrfState: memoryFile({2: other.vrf})},
        {xmssCache: unreadable, vrfState: unreadable},
      ]) {
        await db.clear();
        const logger = getMockedLogger();
        const [signer] = await buildXmssSigners([source], fileRanges, {db, logger, files});
        expect(signer.xmssKey.publicKey()).toEqual(xmssKey.publicKey());
        expect(signer.vrfTree.root()).toEqual(vrfTree.root());
        expect(logger.warn).toHaveBeenCalledTimes(files.xmssCache === unreadable ? 1 : 2);
        expect(logger.info).toHaveBeenLastCalledWith(
          "Loaded XMSS keys",
          expect.objectContaining({cached: 0, xmssFromFile: 0, vrfFromFile: 0})
        );
      }
    });
  });
});
