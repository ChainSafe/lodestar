import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {RootHex, Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice, PayloadStatus, ProtoBlock} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice isProposerEquivocation", () => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorParentPayload = new Uint8Array(32).fill(0x33);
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

  const forkChoice = new NativeForkChoice(
    gloasConfig,
    makeStore(),
    {
      block: toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
        parentBlockHash: toRootHex(anchorParentPayload),
        executionPayloadBlockHash: toRootHex(anchorParentPayload),
        executionStatus: ExecutionStatus.Syncing,
        payloadStatus: PayloadStatus.PENDING,
      }),
      stateSlot: genesisSlot,
      genesisTime: 0,
      genesisValidatorsRoot: new Uint8Array(32),
      justifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
      payloadBlockHash: new Uint8Array(32).fill(0x22),
      bidParentBlockHash: anchorParentPayload,
    },
    null
  );

  function importBlock(slot: Slot, proposerIndex: number, stateRootByte: number): RootHex {
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = slot;
    block.proposerIndex = proposerIndex;
    block.parentRoot = genesisRoot;
    block.stateRoot = new Uint8Array(32).fill(stateRootByte);
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(slot);
    return forkChoice.onBlock(block, state, 0, 0, slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available)
      .blockRoot;
  }

  function protoBlock(blockRoot: RootHex): ProtoBlock {
    const block = forkChoice.getBlockHexDefaultStatus(blockRoot);
    if (block === null) throw new Error(`unknown block ${blockRoot}`);
    return block;
  }

  it("is true only once the same proposer has two blocks at one slot", () => {
    const first = importBlock(genesisSlot + 1, 7, 1);
    const otherProposer = importBlock(genesisSlot + 1, 8, 2);
    expect(forkChoice.isProposerEquivocation(protoBlock(first))).toBe(false);

    const second = importBlock(genesisSlot + 1, 7, 3);
    expect(forkChoice.isProposerEquivocation(protoBlock(first))).toBe(true);
    expect(forkChoice.isProposerEquivocation(protoBlock(second))).toBe(true);
    expect(forkChoice.isProposerEquivocation(protoBlock(otherProposer))).toBe(false);
  });
});
