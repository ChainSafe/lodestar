import {once} from "node:events";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {describe, expect, it, onTestFinished} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {xmssPubkeyCache} from "@lodestar/native/pubkeys";
import {XMSS_SIGNATURE_SIZE, XmssSigner, XmssTree, xmssVerifyMany} from "@lodestar/native/xmss";
import {
  SignatureSetType,
  createAggregateSignatureSetFromComponents,
  createIndexedSignatureSetFromComponents,
  createSingleSignatureSetFromComponents,
  toXmssSignatureSet,
} from "../../../src/index.js";

describe("toXmssSignatureSet", () => {
  it("keeps the validator index and pads the signing root with eight trailing zeros", () => {
    const root = Buffer.alloc(34, 0xab).subarray(1, 33);
    const signature = new Uint8Array(XMSS_SIGNATURE_SIZE);
    const set = toXmssSignatureSet(createIndexedSignatureSetFromComponents(42, root, signature));
    root.fill(0);
    expect(set).toEqual({index: 42, message: new Uint8Array(40).fill(0xab, 0, 32), signature});
    expect(set.signature).toBe(signature);
  });

  it("defers indexed lookups to the worker and preserves explicit state keys in the same batch", async () => {
    const parentDir = mkdtempSync(join(tmpdir(), "lodestar-xmss-"));
    onTestFinished(() => rmSync(parentDir, {recursive: true, force: true}));
    const seed = new Uint8Array(32).fill(7);
    const tree = await XmssTree.generate(seed, 0);
    onTestFinished(() => tree.close());
    const publicKey = tree.publicKey();
    const key = {parentDir, publicKey};
    await XmssSigner.createLeafHistory(key);
    await tree.installTreeCache(parentDir);
    const signer = await XmssSigner.open(key, seed);
    onTestFinished(() => signer.close());
    const message = new Uint8Array(40).fill(0x42, 0, 32);
    const signature = await signer.sign(message);
    const root = message.subarray(0, 32);

    xmssPubkeyCache.reset();
    onTestFinished(() => xmssPubkeyCache.reset());
    const sets = [
      createIndexedSignatureSetFromComponents(1, root, signature),
      createIndexedSignatureSetFromComponents(0, root, signature),
      createSingleSignatureSetFromComponents(publicKey, root, signature),
    ].map(toXmssSignatureSet);
    expect(sets[2].publicKey).toBe(publicKey);
    expect(() => xmssVerifyMany(sets)).toThrow("PubkeyIndexNotFound");
    xmssPubkeyCache.append(0, new Uint8Array(40));
    xmssPubkeyCache.append(1, publicKey);

    const worker = new Worker(new URL("../../utils/xmssVerifierWorker.ts", import.meta.url), {
      execArgv: ["--import", "tsx"],
      workerData: sets,
    });
    const [[results], [exitCode]] = await Promise.all([once(worker, "message"), once(worker, "exit")]);
    expect(exitCode).toBe(0);
    expect(results).toEqual([true, false, true]);
  });

  it.each([0, 31, 33, 40])("rejects a %i-byte signing root before padding", (length) => {
    const set = createIndexedSignatureSetFromComponents(0, new Uint8Array(length), new Uint8Array(XMSS_SIGNATURE_SIZE));
    expect(() => toXmssSignatureSet(set)).toThrow(RangeError);
  });

  it("rejects BLS aggregate and committee sets", () => {
    const aggregate = createAggregateSignatureSetFromComponents([0, 1], new Uint8Array(32), new Uint8Array(96));
    expect(() => toXmssSignatureSet(aggregate)).toThrow("Unsupported XMSS signature set type aggregate");
    expect(() =>
      toXmssSignatureSet({
        ...aggregate,
        type: SignatureSetType.committee,
        committeePubkeysId: 0,
        slot: 0,
        committeeIndices: [0],
        aggregationBits: BitArray.fromBoolArray([true, true]),
      })
    ).toThrow("Unsupported XMSS signature set type committee");
  });
});
