import {createHash} from "node:crypto";
import {describe, expect, it} from "vitest";
import {
  VRF_INTEROP_FIRST_SLOT,
  VRF_INTEROP_LAST_SLOT,
  VRF_MAX_RANGE_SLOTS,
  VRF_TREE_DEPTH,
  VRF_VALUE_SIZE,
  VrfTree,
  vrfInteropSeed,
  vrfVerify,
} from "../src/vrf.js";

const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, "hex"));
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const proofDigest = (proof: Uint8Array[]): string => createHash("sha256").update(Buffer.concat(proof)).digest("hex");

describe("vrf", () => {
  // Roots and proofs of `py-lean-pq` 0.24.0b1's `VrfKey.from_seed_pruned(seed, first, last)`
  it("builds leanVRF's tree over a range of slots", async () => {
    const seed = new Uint8Array(32).fill(9);
    const tree = VrfTree.fromSeed(seed, 5, 1500);
    expect([tree.firstSlot(), tree.lastSlot()]).toEqual([5, 1500]);
    expect(toHex(tree.root())).toBe("9a3b1372d881427265347b98101658a1d03a65932cb35edc89e493f0ee2192349c458077b88d9e8b");
    expect((await VrfTree.build(seed, 5, 1500)).root()).toEqual(tree.root());

    const proof = tree.proof(1024);
    expect(proof.length).toBe(VRF_TREE_DEPTH + 1);
    expect(proof.every((value) => value.length === VRF_VALUE_SIZE)).toBe(true);
    expect(proofDigest(proof)).toBe("1b8757ddc175c08d50b8bfe71f7014e2290bc80d85d941a79216ec19c654238e");

    expect(vrfVerify(tree.root(), 1024, proof)).toBe(true);
    expect(vrfVerify(tree.root(), 1025, proof)).toBe(false);
    const forged = proof.slice();
    forged[VRF_TREE_DEPTH] = new Uint8Array(VRF_VALUE_SIZE);
    expect(vrfVerify(tree.root(), 1024, forged)).toBe(false);
    expect(() => tree.proof(4)).toThrow("SlotOutOfRange");
    expect(() => tree.proof(1501)).toThrow("SlotOutOfRange");
  });

  // The slots `0:1048575` of orb-devnet-0
  it("builds a tree over 2^20 slots", async () => {
    const tree = await VrfTree.build(new Uint8Array(32).fill(11), 0, 2 ** 20 - 1);
    expect(toHex(tree.root())).toBe("7c0b8e1e915da2189d9f839ca0a009eeedfd4e6b01bed441224dd06ebb72522b2b438c86e124986d");
    expect(proofDigest(tree.proof(777777))).toBe("1468addcec78d4e938895ab17da8e6aa17f3814ad7819e41bed580839a47b9c4");
  });

  // The caches of leanVRF's `VrfKey::pruned(seed, 0..=last)`, as the `.vrf` files of the genesis tool hold them. The
  // nodes of the second one are above the subtrees a proof rebuilds
  it.each([
    [2 ** 20 - 1, "296866fc990355ff51cc6f5abc729945acf11cecf2860c731db319c28397ac78"],
    [2 ** 21 - 1, "a6f7aaf7202871e4155d682eb3ac2d8896430e24a47b45f89d255dbc7aca96d5"],
  ])("loads a tree over the slots 0:%i from leanVRF's cache of it", async (last, digest) => {
    const seed = new Uint8Array(32).fill(11);
    const tree = await VrfTree.build(seed, 0, last);
    const cache = tree.toCache();
    expect(createHash("sha256").update(cache).digest("hex")).toBe(digest);

    const loaded = VrfTree.fromCache(seed, tree.root(), cache);
    expect([loaded.firstSlot(), loaded.lastSlot()]).toEqual([0, last]);
    expect(loaded.root()).toEqual(tree.root());
    expect(loaded.proof(777777)).toEqual(tree.proof(777777));

    expect(() => VrfTree.fromCache(new Uint8Array(32).fill(12), tree.root(), cache)).toThrow("InvalidCache");
    expect(() => VrfTree.fromCache(seed, new Uint8Array(VRF_VALUE_SIZE), cache)).toThrow("InvalidCache");
    expect(() => VrfTree.fromCache(seed, tree.root(), cache.subarray(1))).toThrow("InvalidCache");
    expect(() => VrfTree.fromCache(seed, tree.root().subarray(1), cache)).toThrow("InvalidRootLength");
    expect(() => VrfTree.fromCache(seed.subarray(1), tree.root(), cache)).toThrow("InvalidSeedLength");
    expect(() => VrfTree.fromSeed(seed, 0, 4095).toCache()).toThrow("UnsupportedCacheHeight");
  });

  it("refuses inputs of the wrong length", () => {
    const tree = VrfTree.fromSeed(new Uint8Array(32), 0, 3);
    const proof = tree.proof(3);
    expect(() => vrfVerify(tree.root().subarray(1), 3, proof)).toThrow("InvalidRootLength");
    expect(() => vrfVerify(tree.root(), 3, proof.slice(1))).toThrow("InvalidProofLength");
    expect(() => vrfVerify(tree.root(), 3, [proof[0].subarray(1), ...proof.slice(1)])).toThrow("InvalidProofLength");
    expect(() => VrfTree.fromSeed(new Uint8Array(31), 0, 3)).toThrow("InvalidSeedLength");
    expect(() => VrfTree.fromSeed(new Uint8Array(32), 0, VRF_MAX_RANGE_SLOTS)).toThrow("InvalidRange");
    expect(() => VrfTree.fromSeed(new Uint8Array(32), 2, 1)).toThrow("InvalidRange");
  });

  it("derives the interop trees from Lighthouse's seeds", () => {
    const blsSecretKey = fromHex("25295f0d1d592a90b333e26e85149708208e9f8e8bc18f6c77bd62f8ad7a6866");
    const seed = vrfInteropSeed(blsSecretKey);
    expect(toHex(seed)).toBe("a393b251fe7d3a03cc3375339f7b63afb880fb85838ab0a5eb111ab368db58c7");
    const tree = VrfTree.fromSeed(seed, VRF_INTEROP_FIRST_SLOT, VRF_INTEROP_LAST_SLOT);
    expect(toHex(tree.root())).toBe("69f2d6518c660b1e0db26ec4f310001da9f4c4d8c3539439dde02c16f84ef136abc06593df9afc57");
    expect(vrfVerify(tree.root(), 77, tree.proof(77))).toBe(true);
  });
});
