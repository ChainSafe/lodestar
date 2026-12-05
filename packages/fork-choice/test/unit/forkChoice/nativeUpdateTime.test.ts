import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice, PayloadStatus} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice updateTime", () => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorPayload = new Uint8Array(32).fill(0x22);
  const anchorParentPayload = new Uint8Array(32).fill(0x33);
  const state = {
    currentJustifiedCheckpoint: genesisCheckpoint,
    finalizedCheckpoint: genesisCheckpoint,
    getBlockRootAtSlot: () => genesisRoot,
    validatorCount: VALIDATOR_COUNT,
  } as unknown as IBeaconStateView;

  function newForkChoice(): NativeForkChoice {
    return new NativeForkChoice(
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
        payloadBlockHash: anchorPayload,
        bidParentBlockHash: anchorParentPayload,
      },
      null
    );
  }

  function importSibling(forkChoice: NativeForkChoice, proposerIndex: number): string {
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = genesisSlot + 1;
    block.proposerIndex = proposerIndex;
    block.parentRoot = genesisRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(block.slot);
    return forkChoice.onBlock(block, state, 0, 0, block.slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available)
      .blockRoot;
  }

  it("recomputes the head when queued votes from the previous slot are applied", () => {
    const forkChoice = newForkChoice();
    const siblings = [importSibling(forkChoice, 0), importSibling(forkChoice, 1)];
    const initialHead = forkChoice.updateHead().blockRoot;
    const target = siblings.find((root) => root !== initialHead);
    if (target === undefined) throw new Error("Expected a sibling that is not the head");

    const currentSlot = forkChoice.getTime();
    forkChoice.onAttestation(
      {
        attestingIndices: [0],
        data: {
          slot: currentSlot,
          index: 0,
          beaconBlockRoot: fromHexString(target),
          source: genesisCheckpoint,
          target: genesisCheckpoint,
        },
        signature: new Uint8Array(96),
      },
      "",
      true
    );
    expect(forkChoice.getHead().blockRoot).toBe(initialHead);

    forkChoice.updateTime(currentSlot + 1);
    expect(forkChoice.getHead().blockRoot).toBe(target);
  });
});
