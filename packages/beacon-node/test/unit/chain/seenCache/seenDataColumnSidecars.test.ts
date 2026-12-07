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

    expect(cache.isRepeatProposal(slot, proposerIndex, 0, blockRoot), "same block root").toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex, 0, otherBlockRoot), "other block root").toBe(true);
    expect(cache.isRepeatProposal(slot, proposerIndex, 1, otherBlockRoot), "other column index").toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex + 1, 0, otherBlockRoot), "other proposer").toBe(false);
    expect(cache.isRepeatProposal(slot + 1, proposerIndex, 0, otherBlockRoot), "other slot").toBe(false);
  });

  it("knows a column index only for the block root it was added with", () => {
    const cache = new SeenDataColumnSidecars();
    cache.add(slot, proposerIndex, 0, blockRoot);

    expect(cache.isKnown(slot, proposerIndex, 0, blockRoot), "same block root").toBe(true);
    expect(cache.isKnown(slot, proposerIndex, 0, otherBlockRoot), "other block root").toBe(false);
    expect(cache.isKnown(slot, proposerIndex, 1, blockRoot), "other column index").toBe(false);
  });

  it("flags a third block root for the same slot and proposer", () => {
    const cache = new SeenDataColumnSidecars();
    const thirdBlockRoot = toRootHex(Buffer.alloc(32, 3));
    cache.add(slot, proposerIndex, 0, blockRoot);
    cache.add(slot, proposerIndex, 1, otherBlockRoot);
    cache.add(slot, proposerIndex, 2, thirdBlockRoot);

    expect(cache.isRepeatProposal(slot, proposerIndex, 2, thirdBlockRoot), "third block root").toBe(true);
    expect(cache.isKnown(slot, proposerIndex, 2, thirdBlockRoot), "third block root not recorded").toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex, 2, blockRoot), "first block root").toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex, 3, otherBlockRoot), "second block root").toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex + 1, 2, thirdBlockRoot), "other proposer").toBe(false);
  });

  it("keeps the first block root seen for a column index", () => {
    const cache = new SeenDataColumnSidecars();
    cache.add(slot, proposerIndex, 0, blockRoot);
    cache.add(slot, proposerIndex, 0, otherBlockRoot);

    expect(cache.isRepeatProposal(slot, proposerIndex, 0, blockRoot), "first block root").toBe(false);
    expect(cache.isRepeatProposal(slot, proposerIndex, 0, otherBlockRoot), "second block root").toBe(true);
  });

  it("prunes slots before the finalized slot", () => {
    const cache = new SeenDataColumnSidecars();
    cache.add(slot, proposerIndex, 0, blockRoot);
    cache.add(slot + 1, proposerIndex, 0, blockRoot);
    cache.prune(slot + 1);

    expect(cache.isRepeatProposal(slot, proposerIndex, 0, otherBlockRoot), "pruned slot after prune").toBe(false);
    expect(cache.isRepeatProposal(slot + 1, proposerIndex, 0, otherBlockRoot), "finalized slot after prune").toBe(true);

    cache.add(slot, proposerIndex, 0, blockRoot);
    expect(cache.isRepeatProposal(slot, proposerIndex, 0, otherBlockRoot), "pruned slot after stale add").toBe(false);
  });

  it("allows one evidence check per slot and proposer", () => {
    const cache = new SeenDataColumnSidecars();

    expect(cache.markEvidenceCheck(slot, proposerIndex), "first check").toBe(true);
    expect(cache.markEvidenceCheck(slot, proposerIndex), "second check").toBe(false);
    expect(cache.markEvidenceCheck(slot, proposerIndex + 1), "other proposer").toBe(true);
    expect(cache.markEvidenceCheck(slot + 1, proposerIndex), "other slot").toBe(true);
  });

  it("does not allow evidence checks before the finalized slot", () => {
    const cache = new SeenDataColumnSidecars();
    cache.markEvidenceCheck(slot + 1, proposerIndex);
    cache.prune(slot + 1);

    expect(cache.markEvidenceCheck(slot, proposerIndex), "pruned slot").toBe(false);
    expect(cache.markEvidenceCheck(slot + 1, proposerIndex), "finalized slot checked before prune").toBe(false);
  });
});
