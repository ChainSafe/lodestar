import {beforeEach, describe, expect, it} from "vitest";
import {toHex} from "@lodestar/utils";
import {NotReorgedReason} from "../../../src/forkChoice/interface.js";
import {ExecutionStatus, ForkChoice, PayloadStatus, ProtoArray, ProtoBlock, UpdateHeadOpt} from "../../../src/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

// A node started from a finalized Gloas state keeps the anchor as its head until it imports a block. The
// anchor's parent is not in fork choice
describe("ForkChoice with a Gloas anchor as head", () => {
  const anchorSlot = genesisSlot;
  const proposalSlot = anchorSlot + 1;
  const unknownParentRoot = toHex(Buffer.alloc(32, 0xaa));
  let forkChoice: ForkChoice;
  let anchor: ProtoBlock;

  beforeEach(() => {
    const store = makeStore();
    store.currentSlot = proposalSlot;
    const protoArray = ProtoArray.initialize(
      toProtoBlock(anchorSlot, unknownParentRoot, true, {
        executionStatus: ExecutionStatus.Syncing,
        payloadStatus: PayloadStatus.PENDING,
      }),
      proposalSlot
    );
    forkChoice = new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null, {
      proposerBoost: true,
      proposerBoostReorg: true,
    });
    anchor = forkChoice.getHead();
    expect(anchor.slot).toBe(anchorSlot);
  });

  it("getProposerHead builds on the anchor", () => {
    const {head, notReorgedReason} = forkChoice.updateAndGetHead({
      mode: UpdateHeadOpt.GetProposerHead,
      msFromSlot: 0,
      slot: proposalSlot,
    });
    expect(head.blockRoot).toBe(anchor.blockRoot);
    expect(notReorgedReason).toBe(NotReorgedReason.ParentBlockNotAvailable);
  });

  it("predictProposerHead keeps the anchor", () => {
    const {head} = forkChoice.updateAndGetHead({
      mode: UpdateHeadOpt.GetPredictedProposerHead,
      msFromSlot: 0,
      slot: proposalSlot,
    });
    expect(head.blockRoot).toBe(anchor.blockRoot);
  });

  it("shouldOverrideForkChoiceUpdate does not override the anchor", () => {
    expect(forkChoice.shouldOverrideForkChoiceUpdate(anchor, 0, proposalSlot)).toEqual({
      shouldOverrideFcu: false,
      reason: NotReorgedReason.ParentBlockNotAvailable,
    });
  });
});
