/// <reference lib="es2024.arraybuffer" />

import {once} from "node:events";
import {mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, relative} from "node:path";
import {Worker} from "node:worker_threads";
import {describe, expect, it, onTestFinished} from "vitest";
import {type XmssKey, XmssSigner, XmssTree, xmssVerify} from "../src/xmss.js";
import {readXmssSets} from "./fixtures/xmss.js";

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lodestar-xmss-"));
  onTestFinished(() => rmSync(dir, {force: true, recursive: true}));
  return dir;
}

function track<T extends XmssSigner | XmssTree>(handle: T): T {
  onTestFinished(() => handle.close());
  return handle;
}

async function provision(logLeaves: number): Promise<{key: XmssKey; seed: Uint8Array}> {
  const seed = new Uint8Array(32).fill(logLeaves + 1);
  const tree = track(await XmssTree.generate(seed, logLeaves));
  const key = {parentDir: tempDir(), publicKey: tree.publicKey()};
  await XmssSigner.createLeafHistory(key);
  await tree.installTreeCache(key.parentDir);
  await tree.close();
  return {key, seed};
}

function leaf(signature: Uint8Array): number {
  return new DataView(signature.buffer, signature.byteOffset, signature.byteLength).getUint32(0);
}

describe("leanXMSS signer", () => {
  it("matches the known answer after importing history and clearing the caller's seed", async () => {
    const [vector] = readXmssSets("known_answer");
    const seed = Uint8Array.from({length: 32}, (_, i) => 0x80 + i);
    const input = seed.slice();
    const generation = XmssTree.generate(input, 2);
    input.fill(0);
    const tree = track(await generation);
    expect(tree.publicKey()).toEqual(new Uint8Array(vector.publicKey));
    const key = {parentDir: tempDir(), publicKey: tree.publicKey()};
    await XmssSigner.importLeafHistory(key, Uint32Array.of(0, 2));
    await tree.installTreeCache(key.parentDir);

    const opening = XmssSigner.open(key, seed);
    seed.fill(0);
    key.publicKey.fill(0);
    const signer = track(await opening);
    const publicKey = signer.publicKey();
    expect(publicKey).toEqual(new Uint8Array(vector.publicKey));
    publicKey.fill(0);
    expect(signer.publicKey()).toEqual(new Uint8Array(vector.publicKey));
    expect(await signer.remainingLeaves()).toBe(1);
    expect(await signer.sign(vector.message)).toEqual(new Uint8Array(vector.signature));
    expect(await signer.remainingLeaves()).toBe(0);
    await expect(signer.sign(vector.message)).rejects.toMatchObject({code: "KeyExhausted"});
  });

  it("keeps checkpoints separate and resumes generation only for the same key", async () => {
    const checkpoint = tempDir();
    const parentDir = relative(process.cwd(), tempDir());
    const seed = new Uint8Array(32).fill(12);
    const tree = track(await XmssTree.generate(seed, 3, checkpoint));
    const key = {parentDir, publicKey: tree.publicKey()};
    await tree.close();
    expect(() => tree.publicKey()).toThrow("TreeClosed");
    await expect(tree.installTreeCache(parentDir)).rejects.toThrow("TreeClosed");
    expect(readdirSync(checkpoint)).toEqual(["checkpoint"]);
    await expect(XmssTree.generate(new Uint8Array(32), 3, checkpoint)).rejects.toMatchObject({
      code: "InvalidCheckpoint",
    });
    const resumed = track(await XmssTree.generate(seed, 3, checkpoint));
    expect(resumed.publicKey()).toEqual(key.publicKey);
    await XmssSigner.createLeafHistory(key);
    const installing = resumed.installTreeCache(parentDir);
    await resumed.close();
    await installing;
    const signer = track(await XmssSigner.open(key, seed));
    expect(await signer.remainingLeaves()).toBe(8);
  });

  it("serializes calls, snapshots queued messages and drains before releasing the lock", async () => {
    const {key, seed} = await provision(11);
    await XmssSigner.importLeafHistory(key, Uint32Array.of(0, 0));
    const signer = track(await XmssSigner.open(key, seed));
    await expect(XmssSigner.open(key, seed)).rejects.toMatchObject({code: "SignerInUse"});
    await expect(XmssSigner.exportLeafHistory(key)).rejects.toMatchObject({code: "SignerInUse"});
    await expect(XmssSigner.importLeafHistory(key, Uint32Array.of(0, 1))).rejects.toMatchObject({code: "SignerInUse"});

    const message = Buffer.alloc(42, 1).subarray(1, 41);
    const first = signer.sign(message);
    message.fill(2);
    const remaining = signer.remainingLeaves();
    const second = signer.sign(message);
    message.fill(3);
    const closing = signer.close();
    expect(signer.close()).toBe(closing);
    await expect(signer.sign(message)).rejects.toMatchObject({code: "SignerClosed"});
    await expect(signer.remainingLeaves()).rejects.toThrow("SignerClosed");
    expect(() => signer.publicKey()).toThrow("SignerClosed");
    await closing;
    expect(await remaining).toBe(2046);
    for (const [i, signature] of (await Promise.all([first, second])).entries()) {
      expect(leaf(signature), `signature ${i}`).toBe(i + 1);
      expect(xmssVerify(key.publicKey, new Uint8Array(40).fill(i + 1), signature), `message ${i}`).toBe(true);
    }
    expect(await XmssSigner.exportLeafHistory(key)).toEqual(Uint32Array.of(0, 1023));
    const reopened = track(await XmssSigner.open(key, seed));
    expect(leaf(await reopened.sign(message))).toBe(1024);
  });

  it("transfers spent ranges to another directory and merges unsorted and duplicate pairs", async () => {
    const {key, seed} = await provision(4);
    const ranges = Uint32Array.of(99, 5, 8, 1, 2, 5, 8, 99).subarray(1, 7);
    const importing = XmssSigner.importLeafHistory(key, ranges);
    ranges.fill(0);
    await importing;
    const spent = await XmssSigner.exportLeafHistory(key);
    expect(spent).toEqual(Uint32Array.of(1, 2, 5, 8));
    const destination = {...key, parentDir: tempDir()};
    await XmssSigner.importLeafHistory(destination, spent);
    await XmssSigner.importLeafHistory(destination, Uint32Array.of(0, 1, 3, 4));
    expect(await XmssSigner.exportLeafHistory(destination)).toEqual(Uint32Array.of(0, 8));
    const tree = track(await XmssTree.generate(seed, 4));
    await tree.installTreeCache(destination.parentDir);
    const signer = track(await XmssSigner.open(destination, seed));
    expect(leaf(await signer.sign(new Uint8Array(40)))).toBe(9);
    await signer.close();
    await expect(XmssSigner.open(destination, seed)).rejects.toMatchObject({code: "KeyExhausted"});
  });

  it("never initializes lost history or overwrites it when installing a cache", async () => {
    const seed = new Uint8Array(32).fill(18);
    const tree = track(await XmssTree.generate(seed, 1));
    const key = {parentDir: tempDir(), publicKey: tree.publicKey()};
    await expect(XmssSigner.open(key, seed)).rejects.toMatchObject({code: "KeyNotFound"});
    await expect(tree.installTreeCache(key.parentDir)).rejects.toMatchObject({code: "KeyNotFound"});
    expect(readdirSync(key.parentDir)).toEqual([]);
    await XmssSigner.createLeafHistory(key);
    await expect(XmssSigner.createLeafHistory(key)).rejects.toMatchObject({code: "PathAlreadyExists"});
    expect(await XmssSigner.exportLeafHistory(key)).toEqual(new Uint32Array());
    await expect(XmssSigner.open(key, seed)).rejects.toMatchObject({code: "MissingTreeCache"});
    await tree.installTreeCache(key.parentDir);
    await expect(XmssSigner.open(key, new Uint8Array(32))).rejects.toMatchObject({code: "WrongSeed"});
    const [keyDir] = readdirSync(key.parentDir);
    writeFileSync(join(key.parentDir, keyDir, "state"), new Uint8Array(1));
    await expect(XmssSigner.open(key, seed)).rejects.toMatchObject({code: "InvalidSignerState"});
    await expect(tree.installTreeCache(key.parentDir)).rejects.toMatchObject({code: "InvalidSignerState"});
  });

  it("blocks queued signatures and reads after a reservation write fails", async () => {
    const {key, seed} = await provision(2);
    const signer = track(await XmssSigner.open(key, seed));
    const [keyDir] = readdirSync(key.parentDir);
    const state = join(key.parentDir, keyDir, "state");
    renameSync(state, `${state}.saved`);
    mkdirSync(state);
    const message = new Uint8Array(40);
    await Promise.all([
      expect(signer.sign(message)).rejects.toThrow(),
      expect(signer.sign(message)).rejects.toMatchObject({code: "SignerStateUnknown"}),
      expect(signer.remainingLeaves()).rejects.toMatchObject({code: "SignerStateUnknown"}),
    ]);
    await signer.close();
  });

  it("distinguishes an empty export from a view truncated by a buffer resize", async () => {
    const publicKey = new Uint8Array(40);
    const key = {parentDir: tempDir(), publicKey};
    const buffer = new ArrayBuffer(8, {maxByteLength: 16});
    const ranges = new Uint32Array(buffer, 0, 2);
    ranges.set([0, 3]);
    buffer.resize(0);
    await expect(XmssSigner.importLeafHistory(key, ranges)).rejects.toThrow("InvalidRange");
    const shared = new Uint32Array(new SharedArrayBuffer(8));
    await expect(XmssSigner.importLeafHistory(key, shared)).rejects.toThrow("InvalidRange");
    expect(readdirSync(key.parentDir)).toEqual([]);
    const source = {parentDir: tempDir(), publicKey};
    await XmssSigner.createLeafHistory(source);
    await XmssSigner.importLeafHistory(key, await XmssSigner.exportLeafHistory(source));
    expect(await XmssSigner.exportLeafHistory(key)).toEqual(new Uint32Array());
  });

  it("rejects malformed keys, directories and leaf history before storage", async () => {
    const seed = new Uint8Array(32);
    const key = {parentDir: tempDir(), publicKey: new Uint8Array(40)};
    await expect(XmssTree.generate(seed.subarray(1), 2)).rejects.toThrow("InvalidSeedLength");
    for (const size of [-1, 1.5, 33, 2 ** 32, Number.NaN]) {
      await expect(XmssTree.generate(seed, size), `logLeaves ${size}`).rejects.toThrow();
    }
    for (const parentDir of ["", "bad\0path", "\ud800"]) {
      await expect(XmssSigner.createLeafHistory({...key, parentDir}), JSON.stringify(parentDir)).rejects.toThrow(
        "InvalidDirectory"
      );
    }
    await expect(XmssSigner.open(key, seed.subarray(1))).rejects.toThrow("InvalidSeedLength");
    await expect(XmssSigner.open({...key, publicKey: new Uint8Array(41)}, seed)).rejects.toThrow(
      "InvalidPublicKeyLength"
    );
    await expect(XmssSigner.importLeafHistory(key, Uint32Array.of(1))).rejects.toThrow("InvalidRange");
    await expect(XmssSigner.importLeafHistory(key, Uint32Array.of(2, 1))).rejects.toThrow("InvalidRange");
    await expect(XmssSigner.importLeafHistory(key, new Uint32Array(2 * (2 ** 20 + 2)))).rejects.toThrow(
      "TooManyRanges"
    );
    const detached = Uint32Array.of(0, 2);
    structuredClone(detached, {transfer: [detached.buffer]});
    await expect(XmssSigner.importLeafHistory(key, detached)).rejects.toThrow("InvalidRange");
    expect(readdirSync(key.parentDir)).toEqual([]);
  });

  it("bounds outstanding work and rejects invalid messages without spending a leaf", async () => {
    const {key, seed} = await provision(1);
    const signer = track(await XmssSigner.open(key, seed));
    const queued = Array.from({length: 32}, () => signer.remainingLeaves());
    await expect(signer.sign(new Uint8Array(40))).rejects.toMatchObject({code: "XmssQueueFull"});
    await Promise.all(queued);
    await expect(signer.sign(new Uint8Array(39))).rejects.toThrow("InvalidMessageLength");
    await expect(signer.sign(new Uint8Array(41))).rejects.toThrow("InvalidMessageLength");
    const short = Object.defineProperty(new Uint8Array(39), "byteLength", {value: 40});
    await expect(signer.sign(short)).rejects.toThrow("InvalidMessageLength");
    expect(leaf(await signer.sign(new Uint8Array(40)))).toBe(0);
  });

  it("releases an unclosed signer's lock on worker exit", async () => {
    const {key, seed} = await provision(3);
    const worker = new Worker(new URL("./fixtures/xmssWorker.ts", import.meta.url), {
      execArgv: ["--import", "tsx"],
      workerData: {key, seed},
    });
    expect(await Promise.all([once(worker, "message"), once(worker, "exit")])).toEqual([[8], [0]]);
    const signer = track(await XmssSigner.open(key, seed));
    expect(await signer.remainingLeaves()).toBe(8);
  });
});
