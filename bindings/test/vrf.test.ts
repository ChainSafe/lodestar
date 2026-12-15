import {createHash} from "node:crypto";
import {describe, expect, it} from "vitest";
import {
  VRF_INTEROP_POPULATED_DEPTH,
  VRF_MAX_POPULATED_DEPTH,
  VRF_TREE_DEPTH,
  VRF_VALUE_SIZE,
  VrfTree,
  vrfInteropSeed,
  vrfVerify,
} from "../src/vrf.js";

const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, "hex"));
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

describe("vrf", () => {
  // Root and proof from the spec's `compute_vrf_*` formulas in Python, with the leaves from 2^12 on zero
  it("builds the tree of the spec's formulas over its populated leaves", async () => {
    const seed = new Uint8Array(32).fill(9);
    const tree = VrfTree.fromSeed(seed, 12);
    expect(tree.populatedDepth()).toBe(12);
    expect(toHex(tree.root())).toBe("b4c1948071a7f0fb0a564708fa9b8a2486bf0f7d17e575d9c814c5c731e94916265ea6ec");
    expect((await VrfTree.build(seed, 12)).root()).toEqual(tree.root());

    const proof = tree.proof(1234);
    expect(proof.length).toBe(VRF_TREE_DEPTH + 1);
    expect(proof.every((value) => value.length === VRF_VALUE_SIZE)).toBe(true);
    expect(createHash("sha256").update(Buffer.concat(proof)).digest("hex")).toBe(
      "5d6302905d351d12ec38001b08d60c2af654bedf4fdb1f883c441386836e7486"
    );

    expect(vrfVerify(tree.root(), 1234, proof)).toBe(true);
    expect(vrfVerify(tree.root(), 1235, proof)).toBe(false);
    const forged = proof.slice();
    forged[VRF_TREE_DEPTH] = new Uint8Array(VRF_VALUE_SIZE);
    expect(vrfVerify(tree.root(), 1234, forged)).toBe(false);
    expect(() => tree.proof(1 << 12)).toThrow("SlotNotPopulated");
  });

  it("refuses inputs of the wrong length", () => {
    const tree = VrfTree.fromSeed(new Uint8Array(32), 2);
    const proof = tree.proof(3);
    expect(() => vrfVerify(tree.root().subarray(1), 3, proof)).toThrow("InvalidRootLength");
    expect(() => vrfVerify(tree.root(), 3, proof.slice(1))).toThrow("InvalidProofLength");
    expect(() => vrfVerify(tree.root(), 3, [proof[0].subarray(1), ...proof.slice(1)])).toThrow("InvalidProofLength");
    expect(() => VrfTree.fromSeed(new Uint8Array(31), 2)).toThrow("InvalidSeedLength");
    expect(() => VrfTree.fromSeed(new Uint8Array(32), VRF_MAX_POPULATED_DEPTH + 1)).toThrow("InvalidDepth");
  });

  it("derives the interop trees of Lighthouse", () => {
    const blsSecretKey = fromHex("25295f0d1d592a90b333e26e85149708208e9f8e8bc18f6c77bd62f8ad7a6866");
    const seed = vrfInteropSeed(blsSecretKey);
    expect(toHex(seed)).toBe("a393b251fe7d3a03cc3375339f7b63afb880fb85838ab0a5eb111ab368db58c7");
    const tree = VrfTree.fromSeed(seed, VRF_INTEROP_POPULATED_DEPTH);
    expect(toHex(tree.root())).toBe("0e9725ba6d74ae9b3c1a09d4ad9d7ef01164cfb201d3757accf5bcbaf3b7048c1b4d0b00");
    expect(vrfVerify(tree.root(), 77, tree.proof(77))).toBe(true);
  });
});
