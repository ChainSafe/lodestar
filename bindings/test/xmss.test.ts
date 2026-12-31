import {createHash} from "node:crypto";
import {describe, expect, it} from "vitest";
import {
  PQ_ROLE,
  XMSS_INTEROP_FIRST_LEAF,
  XMSS_INTEROP_LAST_LEAF,
  XMSS_MAX_BATCH_SIZE,
  XMSS_MESSAGE_SIZE,
  XMSS_SIGNATURE_SIZE,
  XmssSecretKey,
  type XmssSignatureSet,
  pqAccountSeed,
  pqVrfSeed,
  pqXmssSeed,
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
  // A vector of `py-lean-pq` 0.26.0, leanVM's leanXMSS library
  it("generates the keys and signatures of the pyspec's library", async () => {
    const key = await XmssSecretKey.generate(filled(32, 0x34), 0, 15);
    expect(toHex(key.publicKey())).toBe(
      "13bb80d0acbf1419e2bc24cc8770229036f262b06852db0526b7f3fe67601bc02cf56bb642ccd43e"
    );
    expect([key.firstLeaf(), key.lastLeaf()]).toEqual([0, 15]);

    const message = filled(XMSS_MESSAGE_SIZE, 0xf2);
    const signature = await key.sign(message, 3);
    expect(signature.length).toBe(XMSS_SIGNATURE_SIZE);
    expect(sha256(signature)).toBe("9c47332a8b83a735bcfc4820752430841dd68eeef5d59a040ff13d6977add341");
    expect(key.signSync(message, 3)).toEqual(signature);
    expect(sha256(key.toCache())).toBe("68a3779a9e4117f550d06fe3fa4dc8a819291da7afe90916ae8156b774904a36");

    expect(xmssVerify(key.publicKey(), message, signature)).toBe(true);
    expect(xmssVerify(key.publicKey(), filled(XMSS_MESSAGE_SIZE, 0xf3), signature)).toBe(false);
    const relabelled = signature.slice();
    relabelled[0] ^= 1;
    expect(xmssVerify(key.publicKey(), message, relabelled)).toBe(false);
  });

  it("refuses leaves outside the key and inputs of the wrong length", async () => {
    const key = await XmssSecretKey.generate(filled(32, 1), 0, 7);
    const message = filled(XMSS_MESSAGE_SIZE, 2);
    expect(() => key.sign(message, 8)).toThrow("LeafOutOfRange");
    expect(() => key.signSync(message, 8)).toThrow("LeafOutOfRange");
    expect(() => key.sign(message.subarray(1), 4)).toThrow("InvalidMessageLength");
    expect(() => XmssSecretKey.generate(filled(31, 1), 0, 1)).toThrow("InvalidSeedLength");
    expect(() => XmssSecretKey.generate(filled(32, 1), 2, 1)).toThrow("EmptyLeafRange");
    expect(() => XmssSecretKey.generate(filled(32, 1), 4, 7)).toThrow("UnsupportedLeafRange");
    expect(() => XmssSecretKey.generate(filled(32, 1), 0, 6)).toThrow("UnsupportedLeafRange");

    const signature = key.signSync(message, 4);
    expect(() => xmssVerify(key.publicKey().subarray(1), message, signature)).toThrow("InvalidPublicKeyLength");
    expect(() => xmssVerify(key.publicKey(), message, signature.subarray(1))).toThrow("InvalidSignatureLength");
  });

  it("loads a key from its cache", async () => {
    const seed = filled(32, 0x34);
    const key = await XmssSecretKey.generate(seed, 0, 2047);
    const cache = key.toCache();
    const loaded = XmssSecretKey.fromCache(seed, key.publicKey(), cache);
    expect(loaded.publicKey()).toEqual(key.publicKey());
    expect([loaded.firstLeaf(), loaded.lastLeaf()]).toEqual([0, 2047]);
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
    expect(toHex(key.publicKey())).toBe(
      "3d2084440bfe6ff8765883c73f0660539291185b83771dd0212963fba206cffa6c08de5816b97d92"
    );
  });

  // The first and the last test case of ERC-8517
  it("derives the seeds of ERC-8517", () => {
    const rootSeed = fromHex(
      "c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04"
    );
    const accountSeed = pqAccountSeed(rootSeed, 1, PQ_ROLE.validator, 0, 0);
    expect(toHex(accountSeed)).toBe("ee1d40066f53bd0d20a88ab57c1280de92664310e9d761cbbdaeca74a4f423ee");
    expect(toHex(pqXmssSeed(accountSeed))).toBe("ba3b36677abd2e43ea745ce0e5edb213f30ed7d9e57d12af13108bfca66f4143");
    expect(toHex(pqVrfSeed(accountSeed))).toBe("e1519a65ee50baa9d450c011348cc35676a172de941b5f38b627e104001ede12");
    expect(toHex(pqAccountSeed(rootSeed, 1, PQ_ROLE.validator, 0, 1))).toBe(
      "43068227ffb4a0eccf2aa741137bcfce1def34d269be0061751daabdf7e4572e"
    );
    expect(() => pqAccountSeed(rootSeed, 0, PQ_ROLE.validator, 0, 0)).toThrow("InvalidChainId");
  });
});
