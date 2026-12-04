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

  it("moves the head to the block that the previous slot's queued votes support", () => {
    const store = makeStore();
    const slot = store.currentSlot;
    const forkChoice = new NativeForkChoice(
      gloasConfig,
      store,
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

    // Two late siblings, so neither gets the proposer boost and the head is a root tiebreak
    const roots = [0, 1].map((proposerIndex) => {
      const block = ssz.gloas.BeaconBlock.defaultValue();
      block.slot = slot;
      block.proposerIndex = proposerIndex;
      block.parentRoot = genesisRoot;
      block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
      block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(slot);
      forkChoice.onBlock(block, state, 12_000, 0, slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available);
      return ssz.gloas.BeaconBlock.hashTreeRoot(block);
    });
    const head = forkChoice.updateHead().blockRoot;
    const other = roots.find((root) => toRootHex(root) !== head);
    if (other === undefined) throw Error("Head is not one of the siblings");

    // Votes from the current slot are queued until the next tick
    forkChoice.onAttestation(
      {
        attestingIndices: Array.from({length: VALIDATOR_COUNT}, (_, i) => i),
        data: {slot, index: 0, beaconBlockRoot: other, source: genesisCheckpoint, target: genesisCheckpoint},
        signature: new Uint8Array(96),
      },
      "",
      true
    );
    expect(forkChoice.getHead().blockRoot).toBe(head);

    forkChoice.updateTime(slot + 1);
    expect(forkChoice.getHead().blockRoot).toBe(toRootHex(other));
  });
});
