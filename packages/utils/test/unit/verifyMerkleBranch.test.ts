import {describe, expect, it} from "vitest";
import {hash, verifyMerkleBranch} from "../../src/verifyMerkleBranch.js";

describe("verifyMerkleBranch", () => {
  const leaves = [1, 2, 3, 4].map((i) => new Uint8Array(32).fill(i));
  const node01 = hash(leaves[0], leaves[1]);
  const node23 = hash(leaves[2], leaves[3]);
  const root = hash(node01, node23);

  it("should accept a valid branch", () => {
    expect(verifyMerkleBranch(leaves[2], [leaves[3], node01], 2, 2, root)).toBe(true);
  });

  it("should reject a branch for the wrong index", () => {
    expect(verifyMerkleBranch(leaves[2], [leaves[3], node01], 2, 3, root)).toBe(false);
  });

  it("should reject a wrong root", () => {
    expect(verifyMerkleBranch(leaves[2], [leaves[3], node01], 2, 2, new Uint8Array(32))).toBe(false);
  });
});
