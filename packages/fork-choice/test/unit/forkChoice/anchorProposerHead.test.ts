import {describe, expect, it} from "vitest";
import {ExecutionStatus, ForkChoice, NotReorgedReason, PayloadStatus, ProtoArray} from "../../../src/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("Forkchoice / proposer reorg checks on a Gloas anchor", () => {
  it("does not reorg a head whose parent is not in fork choice", () => {
    const anchor = toProtoBlock(genesisSlot, `0x${"aa".repeat(32)}`, true, {
      executionStatus: ExecutionStatus.Syncing,
      payloadStatus: PayloadStatus.PENDING,
    });
    const forkChoice = new ForkChoice(
      gloasConfig,
      makeStore(),
      ProtoArray.initialize(anchor, anchor.slot),
      VALIDATOR_COUNT,
      null,
      {proposerBoost: true, proposerBoostReorg: true}
    );

    expect(forkChoice.shouldOverrideForkChoiceUpdate(anchor, 0, anchor.slot)).toEqual({
      shouldOverrideFcu: false,
      reason: NotReorgedReason.ParentBlockNotAvailable,
    });
    expect(forkChoice.getProposerHead(anchor, 0, anchor.slot + 1)).toEqual({
      proposerHead: anchor,
      isHeadTimely: anchor.timeliness,
      notReorgedReason: NotReorgedReason.ParentBlockNotAvailable,
    });
  });
});
