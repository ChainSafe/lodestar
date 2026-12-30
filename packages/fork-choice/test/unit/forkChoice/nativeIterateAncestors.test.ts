import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {RootHex, Slot, phase0, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice, PayloadStatus, ProtoBlock} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice iterateAncestorBlocks", () => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorPayload = new Uint8Array(32).fill(0x22);
  const anchorParentPayload = new Uint8Array(32).fill(0x33);

  function stateWith(justified: phase0.Checkpoint, finalized: phase0.Checkpoint): IBeaconStateView {
    return {
      currentJustifiedCheckpoint: justified,
      finalizedCheckpoint: finalized,
      computeUnrealizedCheckpoints: () => ({justifiedCheckpoint: justified, finalizedCheckpoint: finalized}),
      getBlockRootAtSlot: () => genesisRoot,
      validatorCount: VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;
  }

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

  // Every block carries the anchor's bid parent hash, so it hangs from its parent's EMPTY variant
  function importBlock(
    forkChoice: NativeForkChoice,
    slot: Slot,
    parentRoot: RootHex,
    state = stateWith(genesisCheckpoint, genesisCheckpoint)
  ): RootHex {
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = slot;
    block.parentRoot = fromHexString(parentRoot);
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(slot);
    forkChoice.updateTime(slot);
    return forkChoice.onBlock(block, state, 0, 0, slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available)
      .blockRoot;
  }

  it("walks the remaining ancestors by root after a prune between steps", () => {
    const forkChoice = newForkChoice();
    forkChoice.setPruneThreshold(0);
    const genesisRootHex = getBlockRoot(genesisSlot);
    // A sibling imported before the canonical chain sits below it, so the prune shifts every kept index
    importBlock(forkChoice, genesisSlot + 1, genesisRootHex);
    const b1 = importBlock(forkChoice, genesisSlot + 2, genesisRootHex);
    const b2 = importBlock(forkChoice, genesisSlot + 3, b1);
    const b3 = importBlock(forkChoice, genesisSlot + 4, b2);
    const b4 = importBlock(forkChoice, genesisSlot + 5, b3);

    const iterator = forkChoice.iterateAncestorBlocks(b4, PayloadStatus.EMPTY);
    expect(iterator.next().value?.blockRoot).toBe(b3);

    const finalized = {epoch: 1, root: fromHexString(b1)};
    importBlock(forkChoice, 2 * SLOTS_PER_EPOCH, b4, stateWith(finalized, finalized));
    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(b1);
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 2);
    expect(forkChoice.prune(b1).map((b) => b.blockRoot)).toContain(genesisRootHex);

    expect(Array.from(iterator, (b) => b.blockRoot)).toEqual([b2, b1]);
  });

  it("ends when the last yielded block is pruned", () => {
    const forkChoice = newForkChoice();
    forkChoice.setPruneThreshold(0);
    const genesisRootHex = getBlockRoot(genesisSlot);
    const b1 = importBlock(forkChoice, genesisSlot + 1, genesisRootHex);
    const b2 = importBlock(forkChoice, genesisSlot + 2, b1);

    const iterator = forkChoice.iterateAncestorBlocks(b2, PayloadStatus.EMPTY);
    expect(iterator.next().value?.blockRoot).toBe(b1);

    const finalized = {epoch: 1, root: fromHexString(b2)};
    importBlock(forkChoice, 2 * SLOTS_PER_EPOCH, b2, stateWith(finalized, finalized));
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 2);
    expect(forkChoice.prune(b2).map((b) => b.blockRoot)).toContain(b1);

    expect(iterator.next().done).toBe(true);
  });

  it("forwardIterateDescendants yields the descendants it started with after a prune between steps", () => {
    const forkChoice = newForkChoice();
    forkChoice.setPruneThreshold(0);
    const genesisRootHex = getBlockRoot(genesisSlot);
    importBlock(forkChoice, genesisSlot + 1, genesisRootHex);
    const b1 = importBlock(forkChoice, genesisSlot + 2, genesisRootHex);
    const b2 = importBlock(forkChoice, genesisSlot + 3, b1);
    const b3 = importBlock(forkChoice, genesisSlot + 4, b2);
    importBlock(forkChoice, genesisSlot + 5, b3);
    const toKey = (b: ProtoBlock): string => `${b.blockRoot}:${b.payloadStatus}`;
    const expected = Array.from(forkChoice.forwardIterateDescendantsDefaultStatus(b1), toKey);

    const iterator = forkChoice.forwardIterateDescendantsDefaultStatus(b1);
    const first = iterator.next().value as ProtoBlock;

    const finalized = {epoch: 1, root: fromHexString(b1)};
    importBlock(forkChoice, 2 * SLOTS_PER_EPOCH, b3, stateWith(finalized, finalized));
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH + 2);
    expect(forkChoice.prune(b1).map((b) => b.blockRoot)).toContain(genesisRootHex);

    expect([toKey(first), ...Array.from(iterator, toKey)]).toEqual(expected);
  });
});
