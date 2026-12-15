import {createHash} from "node:crypto";
import {describe, expect, it} from "vitest";
import {
  XMSS_INTEROP_FIRST_LEAF,
  XMSS_INTEROP_LAST_LEAF,
  XMSS_MAX_BATCH_SIZE,
  XMSS_MESSAGE_SIZE,
  XMSS_SIGNATURE_SIZE,
  XmssSecretKey,
  type XmssSignatureSet,
  xmssInteropSeed,
  xmssVerify,
  xmssVerifyBatch,
} from "../src/xmss.js";

const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, "hex"));
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const filled = (length: number, byte: number): Uint8Array => new Uint8Array(length).fill(byte);

/** The standard eth2 interop BLS secret key of validator 0. */
const INTEROP_SECRET_KEY_0 = fromHex("25295f0d1d592a90b333e26e85149708208e9f8e8bc18f6c77bd62f8ad7a6866");

describe("xmss", () => {
  // A vector of `py-lean-pq` 0.23.0b3, the pyspec's leanXMSS library, as Lighthouse's `matches_the_pyspec_library`
  it("generates the keys and signatures of the pyspec's library", async () => {
    const key = await XmssSecretKey.generate(filled(32, 0x34), 0, 15);
    expect(toHex(key.publicKey())).toBe("8b04689f0e1d4281460bf4a8c20d4b4ed9bdb954ca5386edc7a4d40c21d35a6d688fe50a");
    expect([key.firstLeaf(), key.lastLeaf()]).toEqual([0, 15]);

    const message = filled(XMSS_MESSAGE_SIZE, 0xf2);
    const signature = await key.sign(message, 3);
    expect(signature.length).toBe(XMSS_SIGNATURE_SIZE);
    expect(sha256(signature)).toBe("fecb7e2a7e8374879b6a75b4336a7b544db97a93621ad72e59b3bb91e1a06449");
    expect(key.signSync(message, 3)).toEqual(signature);
    expect(sha256(key.toCache())).toBe("ba5afe1c1d2a6ca2cd78ea5b35d10f1a77fe315913e9094f2694c13a4656853c");

    expect(xmssVerify(key.publicKey(), message, signature)).toBe(true);
    expect(xmssVerify(key.publicKey(), filled(XMSS_MESSAGE_SIZE, 0xf3), signature)).toBe(false);
    const relabelled = signature.slice();
    relabelled[0] ^= 1;
    expect(xmssVerify(key.publicKey(), message, relabelled)).toBe(false);
  });

  it("refuses leaves outside the key and inputs of the wrong length", async () => {
    const key = await XmssSecretKey.generate(filled(32, 1), 4, 7);
    const message = filled(XMSS_MESSAGE_SIZE, 2);
    expect(() => key.sign(message, 8)).toThrow("LeafOutOfRange");
    expect(() => key.signSync(message, 3)).toThrow("LeafOutOfRange");
    expect(() => key.sign(message.subarray(1), 4)).toThrow("InvalidMessageLength");
    expect(() => XmssSecretKey.generate(filled(31, 1), 0, 1)).toThrow("InvalidSeedLength");
    expect(() => XmssSecretKey.generate(filled(32, 1), 2, 1)).toThrow("EmptyLeafRange");

    const signature = key.signSync(message, 4);
    expect(() => xmssVerify(key.publicKey().subarray(1), message, signature)).toThrow("InvalidPublicKeyLength");
    expect(() => xmssVerify(key.publicKey(), message, signature.subarray(1))).toThrow("InvalidSignatureLength");
  });

  it("loads a key from its cache", async () => {
    const seed = filled(32, 0x34);
    const key = await XmssSecretKey.generate(seed, 1020, 1030);
    const cache = key.toCache();
    const loaded = XmssSecretKey.fromCache(seed, key.publicKey(), cache);
    expect(loaded.publicKey()).toEqual(key.publicKey());
    expect([loaded.firstLeaf(), loaded.lastLeaf()]).toEqual([1020, 1030]);
    const message = filled(XMSS_MESSAGE_SIZE, 0xf2);
    expect(await loaded.sign(message, 1024)).toEqual(await key.sign(message, 1024));

    const tampered = cache.slice();
    tampered[8] ^= 1;
    expect(() => XmssSecretKey.fromCache(seed, key.publicKey(), tampered)).toThrow("InvalidCache");
    expect(() => XmssSecretKey.fromCache(filled(32, 0x35), key.publicKey(), cache)).toThrow("InvalidCache");
  });

  it("verifies a batch only if every set verifies", async () => {
    const keys = await Promise.all([1, 2].map((byte) => XmssSecretKey.generate(filled(32, byte), 0, 31)));
    const sets: XmssSignatureSet[] = [];
    for (let i = 0; i < 24; i++) {
      const key = keys[i % 2];
      const message = filled(XMSS_MESSAGE_SIZE, i);
      sets.push({message, publicKey: key.publicKey(), signature: await key.sign(message, i >> 1)});
    }
    expect(await xmssVerifyBatch(sets)).toBe(true);
    expect(await xmssVerifyBatch([])).toBe(true);

    const swapped = sets.slice();
    swapped[13] = {...sets[13], publicKey: keys[0].publicKey()};
    expect(await xmssVerifyBatch(swapped)).toBe(false);

    await expect(xmssVerifyBatch([{...sets[0], signature: sets[0].signature.subarray(1)}])).rejects.toThrow(
      "InvalidSignatureLength"
    );
    await expect(xmssVerifyBatch(new Array(XMSS_MAX_BATCH_SIZE + 1).fill(sets[0]))).rejects.toThrow("TooManySets");
  });

  it("derives the interop keys of Lighthouse", {timeout: 60_000}, async () => {
    expect(toHex(xmssInteropSeed(INTEROP_SECRET_KEY_0))).toBe(
      "502bd73e01cb0f7580841b8aff3f1f574d8a8bdbe70bcbbc1007801363fb985b"
    );
    const key = await XmssSecretKey.generateInterop(INTEROP_SECRET_KEY_0);
    expect([key.firstLeaf(), key.lastLeaf()]).toEqual([XMSS_INTEROP_FIRST_LEAF, XMSS_INTEROP_LAST_LEAF]);
    expect(toHex(key.publicKey())).toBe("a7653c13ffc9b7f3590946c8f9dd458c0b321cbae2d20c590c638b63ece47b283265f266");
  });
});
