import {describe, expect, it} from "vitest";
import {toRootHex} from "@lodestar/utils";
import {SeenDataColumnSidecars} from "../../../../src/chain/seenCache/seenDataColumnSidecars.js";

describe("SeenDataColumnSidecars", () => {
  const slot = 32;
  const proposerIndex = 1;
  const blockRoot = toRootHex(Buffer.alloc(32, 1));
  const otherBlockRoot = toRootHex(Buffer.alloc(32, 2));

  it("flags another block root for the same slot, proposer and column index", () => {
    const cache = new SeenDataColumnSidecars();
    cache.add(slot, proposerIndex, 0, blockRoot);

    expect(cache.isRepeatProposal(slot, proposerIndex, 0, blockRoot)).toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex, 0, otherBlockRoot)).toBe(true);
    expect(cache.isRepeatProposal(slot, proposerIndex, 1, otherBlockRoot)).toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex + 1, 0, otherBlockRoot)).toBe(false);
    expect(cache.isRepeatProposal(slot + 1, proposerIndex, 0, otherBlockRoot)).toBe(false);
  });

  it("keeps the first block root seen for a column index", () => {
    const cache = new SeenDataColumnSidecars();
    cache.add(slot, proposerIndex, 0, blockRoot);
    cache.add(slot, proposerIndex, 0, otherBlockRoot);

    expect(cache.isRepeatProposal(slot, proposerIndex, 0, blockRoot)).toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex, 0, otherBlockRoot)).toBe(true);
  });

  it("prunes slots before the finalized slot", () => {
    const cache = new SeenDataColumnSidecars();
    cache.add(slot, proposerIndex, 0, blockRoot);
    cache.add(slot + 1, proposerIndex, 0, blockRoot);
    cache.prune(slot + 1);

    expect(cache.isRepeatProposal(slot, proposerIndex, 0, otherBlockRoot)).toBe(false);
    expect(cache.isRepeatProposal(slot + 1, proposerIndex, 0, otherBlockRoot)).toBe(true);

    cache.add(slot, proposerIndex, 0, blockRoot);
    expect(cache.isRepeatProposal(slot, proposerIndex, 0, otherBlockRoot)).toBe(false);
  });

  it("allows one evidence check per slot and proposer", () => {
    const cache = new SeenDataColumnSidecars();

    expect(cache.markEvidenceCheck(slot, proposerIndex)).toBe(true);
    expect(cache.markEvidenceCheck(slot, proposerIndex)).toBe(false);
    expect(cache.markEvidenceCheck(slot, proposerIndex + 1)).toBe(true);
    expect(cache.markEvidenceCheck(slot + 1, proposerIndex)).toBe(true);
  });

  it("does not allow evidence checks before the finalized slot", () => {
    const cache = new SeenDataColumnSidecars();
    cache.markEvidenceCheck(slot + 1, proposerIndex);
    cache.prune(slot + 1);

    expect(cache.markEvidenceCheck(slot, proposerIndex)).toBe(false);
    expect(cache.markEvidenceCheck(slot + 1, proposerIndex)).toBe(false);
  });
});
