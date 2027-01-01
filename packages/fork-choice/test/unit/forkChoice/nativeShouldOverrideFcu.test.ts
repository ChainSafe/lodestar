import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {NotReorgedReason} from "../../../src/forkChoice/interface.js";
import {ExecutionStatus, NativeForkChoice, PayloadStatus, ProtoBlock} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice shouldOverrideForkChoiceUpdate", () => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorPayload = new Uint8Array(32).fill(0x33);
  const state = {
    currentJustifiedCheckpoint: genesisCheckpoint,
    finalizedCheckpoint: genesisCheckpoint,
    computeUnrealizedCheckpoints: () => ({
      justifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
    }),
    getBlockRootAtSlot: () => genesisRoot,
    validatorCount: VALIDATOR_COUNT,
  } as unknown as IBeaconStateView;
  const lateMs = gloasConfig.SLOT_DURATION_MS - 1;

  function newForkChoice(proposerBoostReorg: boolean): NativeForkChoice {
    return new NativeForkChoice(
      gloasConfig,
      makeStore(),
      {
        block: toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
          parentBlockHash: toRootHex(anchorPayload),
          executionPayloadBlockHash: toRootHex(anchorPayload),
          executionStatus: ExecutionStatus.Syncing,
          payloadStatus: PayloadStatus.PENDING,
        }),
        stateSlot: genesisSlot,
        genesisTime: 0,
        genesisValidatorsRoot: new Uint8Array(32),
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        payloadBlockHash: new Uint8Array(32).fill(0x22),
        bidParentBlockHash: anchorPayload,
      },
      null,
      {proposerBoost: true, proposerBoostReorg}
    );
  }

  function importBlock(
    forkChoice: NativeForkChoice,
    slot: Slot,
    parentRoot: Uint8Array,
    receiveDelayMs: number,
    stateRootSalt = 0
  ): ProtoBlock {
    forkChoice.updateTime(slot);
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = slot;
    block.proposerIndex = slot;
    block.parentRoot = parentRoot;
    block.stateRoot = new Uint8Array(32).fill(slot * 16 + stateRootSalt);
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorPayload;
    return forkChoice.onBlock(
      block,
      state,
      receiveDelayMs,
      0,
      slot,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
  }

  function chain(proposerBoostReorg: boolean, headDelayMs: number) {
    const forkChoice = newForkChoice(proposerBoostReorg);
    // The store's clock starts at slot 3, the first slot a block can be timely in
    const parent = importBlock(forkChoice, genesisSlot + 3, genesisRoot, 0);
    const head = importBlock(forkChoice, genesisSlot + 4, fromHexString(parent.blockRoot), headDelayMs);
    return {forkChoice, parent, head};
  }

  it("overrides a late head in shouldOverrideForkChoiceUpdate while predictProposerHead requires projected parent support", () => {
    const {forkChoice, parent, head} = chain(true, lateMs);
    expect(forkChoice.shouldOverrideForkChoiceUpdate(head, lateMs, head.slot)).toEqual({
      shouldOverrideFcu: true,
      parentBlock: expect.objectContaining({blockRoot: parent.blockRoot}),
    });
    // Without parent votes, projected parent weight is 0 (<= 160%), so predictProposerHead keeps head.
    expect(forkChoice.predictProposerHead(head, lateMs, head.slot).blockRoot).toBe(head.blockRoot);
  });

  it("keeps a timely head", () => {
    const {forkChoice, head} = chain(true, 0);
    expect(forkChoice.shouldOverrideForkChoiceUpdate(head, 0, head.slot)).toEqual({
      shouldOverrideFcu: false,
      reason: NotReorgedReason.HeadBlockIsTimely,
    });
    expect(forkChoice.predictProposerHead(head, 0, head.slot).blockRoot).toBe(head.blockRoot);
  });

  it("keeps the head when proposer boost reorg is disabled", () => {
    const {forkChoice, head} = chain(false, lateMs);
    expect(forkChoice.shouldOverrideForkChoiceUpdate(head, lateMs, head.slot)).toEqual({
      shouldOverrideFcu: false,
      reason: NotReorgedReason.ProposerBoostReorgDisabled,
    });
  });

  it("keeps the head past the reorg cutoff of the proposal slot", () => {
    const {forkChoice, head} = chain(true, lateMs);
    expect(forkChoice.shouldOverrideForkChoiceUpdate(head, lateMs, head.slot + 1)).toEqual({
      shouldOverrideFcu: false,
      reason: NotReorgedReason.ReorgMoreThanOneSlot,
    });
  });

  it("overrides a timely head whose proposer equivocated", () => {
    const {forkChoice, parent, head} = chain(true, 0);
    importBlock(forkChoice, head.slot, fromHexString(parent.blockRoot), 0, 1);
    expect(forkChoice.shouldOverrideForkChoiceUpdate(head, 0, head.slot).shouldOverrideFcu).toBe(true);
  });
});
