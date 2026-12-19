import {createHash, pbkdf2Sync} from "node:crypto";
import {describe, expect, it} from "vitest";
import {VrfTree} from "../src/vrf.js";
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
  // The key of `py-lean-pq` 0.24.0b1, the pyspec's leanXMSS library, as leanVM 0.25 orders it (`P || root`), and its
  // leanVM 0.25 signature
  it("generates the keys and signatures of leanVM 0.25", async () => {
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
    expect(toHex(key.publicKey())).toBe(
      "3d2084440bfe6ff8765883c73f0660539291185b83771dd0212963fba206cffa6c08de5816b97d92"
    );
  });

  // Account 0 of the Kurtosis default mnemonic on chain 3151908, as eth2-val-tools' `pq-keys` and `pq-registration`
  // write it with leanVM 0.25 (the Go bindings, `leanvm.org/go` v0.25.0): its keys over the devnet's leaves and slots,
  // and its proof of possession, signed at the key's last leaf, which the EIP-8483 registration contract verifies
  it("derives the keys and signs as eth2-val-tools", {timeout: 60_000}, async () => {
    const mnemonic =
      "giant issue aisle success illegal bike spike question tent bar rely arctic volcano long crawl hungry vocal artwork sniff fantasy very lucky have athlete";
    const rootSeed = new Uint8Array(pbkdf2Sync(mnemonic, "mnemonic", 2048, 64, "sha512"));
    const accountSeed = pqAccountSeed(rootSeed, 3151908, PQ_ROLE.validator, 0);
    const key = await XmssSecretKey.generate(pqXmssSeed(accountSeed), 0, 65535);
    expect(toHex(key.publicKey())).toBe(
      "2ad2d11e55b7e95115443ae65c6a3419d83f5536e3f0a6d4c135badee3f8f93a98d35455d7c791a5"
    );
    const tree = await VrfTree.build(pqVrfSeed(accountSeed), 0, 1048575);
    expect(toHex(tree.root())).toBe("b7f6b0ee5ffdc48aad5566cdfdca63c3f409648af86149476705a5f165dc3ed3be7b2bb9d7862a5e");

    // keccak256(keccak256("leanXMSS registration proof of possession v1") || uint256(3151908) || bls || xmss) || 0^8
    const message = fromHex("9cc82266fec98d5deddf373a68d493b75b7179ec5c7917df139e3821f15309250000000000000000");
    const signature = await key.sign(message, 65535);
    expect(toHex(signature.subarray(0, 4))).toBe("0000ffff");
    expect(sha256(signature)).toBe("c17e191ac887d35d823de11bc2b9bdc035ac94962912d153ff52188dece5f666");
  });

  it("derives the seeds of ERC-8517", () => {
    const rootSeed = fromHex(
      "c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04"
    );
    const accountSeed = pqAccountSeed(rootSeed, 1, PQ_ROLE.validator, 0);
    expect(toHex(accountSeed)).toBe("78897286a417216b2c8fed7023496767bff03e25ce194c3c8123ab1a93feaed1");
    expect(toHex(pqXmssSeed(accountSeed))).toBe("aa81fb7ad2abaadad451a643181480e0c96b3edbfd71a09aea5fe5032072227e");
    expect(toHex(pqVrfSeed(accountSeed))).toBe("e5048c4e07939596458c5b78ce63143c8ba44d228254ab5d8e8325349d740b42");
    expect(() => pqAccountSeed(rootSeed, 0, PQ_ROLE.validator, 0)).toThrow("InvalidChainId");
  });
});
