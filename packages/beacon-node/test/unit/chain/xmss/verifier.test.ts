import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll, beforeAll, describe, expect, it, onTestFinished} from "vitest";
import {xmssPubkeyCache} from "@lodestar/native/pubkeys";
import {XMSS_VERIFY_MANY_MAX_SETS, XmssSigner, XmssTree} from "@lodestar/native/xmss";
import {
  createAggregateSignatureSetFromComponents,
  createIndexedSignatureSetFromComponents,
  createSingleSignatureSetFromComponents,
} from "@lodestar/state-transition";
import {IXmssVerifier, XmssMultiThreadWorkerPool, XmssSingleThreadVerifier} from "../../../../src/chain/xmss/index.js";
import {QueueErrorCode} from "../../../../src/util/queue/index.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";
import {createMetricsTest} from "../../metrics/utils.js";

const root = new Uint8Array(32).fill(0x42);
let signature: Uint8Array;
let publicKey: Uint8Array;

beforeAll(async () => {
  const seed = new Uint8Array(32).fill(19);
  const parentDir = mkdtempSync(join(tmpdir(), "lodestar-xmss-verifier-"));
  try {
    const tree = await XmssTree.generate(seed, 0);
    try {
      publicKey = tree.publicKey();
      const key = {parentDir, publicKey};
      await XmssSigner.createLeafHistory(key);
      await tree.installTreeCache(parentDir);
      const signer = await XmssSigner.open(key, seed);
      try {
        signature = await signer.sign(new Uint8Array(40).fill(0x42, 0, 32));
      } finally {
        await signer.close();
      }
    } finally {
      await tree.close();
    }
  } finally {
    rmSync(parentDir, {recursive: true, force: true});
  }
  xmssPubkeyCache.reset();
  xmssPubkeyCache.append(0, publicKey);
});

afterAll(() => xmssPubkeyCache.reset());

function indexed(index = 0) {
  return createIndexedSignatureSetFromComponents(index, root, signature);
}

function verifier(workers: number, metrics: ReturnType<typeof createMetricsTest> | null = null): IXmssVerifier {
  const service =
    workers === 0
      ? new XmssSingleThreadVerifier({metrics})
      : new XmssMultiThreadWorkerPool({xmssWorkerCount: workers}, {logger: getMockedLogger(), metrics});
  onTestFinished(() => service.close());
  return service;
}

describe.each([0, 2])("XMSS verification with %i workers", (workers) => {
  it("preserves mixed results across native batches and accepts empty input", async () => {
    const service = verifier(workers);
    expect(await service.verifyMany([])).toEqual([]);
    const explicit = createSingleSignatureSetFromComponents(publicKey, root, signature);
    const cases = [indexed(), {...explicit, signingRoot: new Uint8Array(32)}, explicit];
    const sets = Array.from({length: 2 * XMSS_VERIFY_MANY_MAX_SETS + 1}, (_, i) => cases[i % cases.length]);
    expect(await service.verifyMany(sets)).toEqual(sets.map((_, i) => i % cases.length !== 1));
    expect(await service.verifyMany(cases, {verifyOnMainThread: true})).toEqual([true, false, true]);
  });

  it("rejects bad inputs and unknown indices separately from invalid signatures", async () => {
    const service = verifier(workers);
    await expect(service.verifyMany([indexed(1)])).rejects.toMatchObject({code: "PubkeyIndexNotFound"});
    await expect(service.verifyMany([indexed(-1)])).rejects.toThrow("InvalidUnsignedInteger");
    await expect(service.verifyMany([{...indexed(), signature: new Uint8Array(96)}])).rejects.toThrow(
      "InvalidSignatureLength"
    );
    await expect(
      service.verifyMany([createSingleSignatureSetFromComponents(new Uint8Array(48), root, signature)])
    ).rejects.toThrow("InvalidPublicKeyLength");
    await expect(service.verifyMany([createAggregateSignatureSetFromComponents([0], root, signature)])).rejects.toThrow(
      "Unsupported XMSS signature set type"
    );
    expect(await service.verifyMany([indexed()])).toEqual([true]);
  });

  it("refuses every entry point after close", async () => {
    const service = verifier(workers);
    await service.close();
    expect(service.canAcceptWork()).toBe(false);
    const aborted = {type: {code: QueueErrorCode.QUEUE_ABORTED}};
    await expect(service.verifyMany([indexed()])).rejects.toMatchObject(aborted);
    await expect(service.verifyMany([indexed()], {verifyOnMainThread: true})).rejects.toMatchObject(aborted);
  });
});

describe("XMSS verification workers", () => {
  it("snapshots only the submitted views before returning to the caller", async () => {
    const service = verifier(1);
    const bytes = Buffer.alloc(16384);
    const msg = bytes.subarray(123, 155);
    const sig = bytes.subarray(200, 200 + signature.length);
    const pk = bytes.subarray(1, 41);
    msg.set(root);
    sig.set(signature);
    pk.set(publicKey);
    const sets = [
      createSingleSignatureSetFromComponents(pk, msg, sig),
      createIndexedSignatureSetFromComponents(0, msg, sig),
    ];
    const result = service.verifyMany(sets);
    bytes.fill(0);
    sets.length = 0;
    expect(await result).toEqual([true, true]);
  });

  it("isolates a cache miss from other submissions in the same dispatch", async () => {
    const metrics = createMetricsTest();
    const service = verifier(1, metrics);
    const results = await Promise.allSettled([
      service.verifyMany([indexed()]),
      service.verifyMany([indexed(5)]),
      service.verifyMany([indexed(), {...indexed(), signingRoot: new Uint8Array(32)}]),
    ]);
    expect(results).toMatchObject([
      {status: "fulfilled", value: [true]},
      {status: "rejected", reason: {code: "PubkeyIndexNotFound"}},
      {status: "fulfilled", value: [true, false]},
    ]);
    const batches = await metrics.register.getSingleMetricAsString("lodestar_xmss_batch_signature_sets");
    expect(batches).toContain("lodestar_xmss_batch_signature_sets_count 1");
    expect(batches).toContain("lodestar_xmss_batch_signature_sets_sum 4");
    expect(service.canAcceptWork()).toBe(true);
  });
});
