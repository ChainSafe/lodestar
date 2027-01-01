import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {RootHex, Slot, phase0, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice, PayloadStatus} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice non-ancestors", () => {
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

  // By default a block carries the anchor's bid parent hash, so it hangs from its parent's EMPTY variant
  function importBlock(
    forkChoice: NativeForkChoice,
    slot: Slot,
    parentRoot: Uint8Array,
    state = stateWith(genesisCheckpoint, genesisCheckpoint),
    parentBlockHash = anchorParentPayload
  ): RootHex {
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = slot;
    block.parentRoot = parentRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = parentBlockHash;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(slot);
    return forkChoice.onBlock(block, state, 0, 0, slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available)
      .blockRoot;
  }

  function deliverPayload(forkChoice: NativeForkChoice, blockRoot: RootHex, blockHash: Uint8Array): void {
    forkChoice.onExecutionPayload(
      blockRoot,
      toRootHex(blockHash),
      1,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );
  }

  it("leaves out a PENDING start block's own EMPTY and FULL", () => {
    const forkChoice = newForkChoice();
    const blockRoot = importBlock(forkChoice, genesisSlot + 1, genesisRoot);
    deliverPayload(forkChoice, blockRoot, new Uint8Array(32).fill(genesisSlot + 1));
    expect(forkChoice.getBlockHex(blockRoot, PayloadStatus.FULL)).not.toBeNull();

    const {ancestors, nonAncestors} = forkChoice.getAllAncestorAndNonAncestorBlocksDefaultStatus(blockRoot);
    expect(ancestors.map((b) => b.blockRoot)).toEqual([blockRoot, getBlockRoot(genesisSlot)]);
    expect(nonAncestors).toEqual([]);
    expect(forkChoice.getAllNonAncestorBlocks(blockRoot, PayloadStatus.FULL).map((b) => b.payloadStatus)).toEqual([
      PayloadStatus.EMPTY,
    ]);
  });

  it("lists a block imported after the start block that does not descend from it", () => {
    const forkChoice = newForkChoice();
    const startRoot = importBlock(forkChoice, genesisSlot + 1, genesisRoot);
    const orphanRoot = importBlock(forkChoice, genesisSlot + 2, genesisRoot);
    importBlock(forkChoice, genesisSlot + 3, fromHexString(startRoot));

    const {nonAncestors} = forkChoice.getAllAncestorAndNonAncestorBlocksDefaultStatus(startRoot);
    expect(nonAncestors.map((b) => [b.blockRoot, b.payloadStatus])).toEqual([[orphanRoot, PayloadStatus.EMPTY]]);
  });

  it("lists the anchor's losing variant", () => {
    const forkChoice = newForkChoice();
    const anchorRoot = getBlockRoot(genesisSlot);
    deliverPayload(forkChoice, anchorRoot, anchorPayload);
    const emptyChildRoot = importBlock(forkChoice, genesisSlot + 1, genesisRoot);
    const fullChildRoot = importBlock(
      forkChoice,
      genesisSlot + 2,
      genesisRoot,
      stateWith(genesisCheckpoint, genesisCheckpoint),
      anchorPayload
    );

    const variants = (blockRoot: RootHex) =>
      forkChoice
        .getAllAncestorAndNonAncestorBlocksDefaultStatus(blockRoot)
        .nonAncestors.map((b) => [b.blockRoot, b.payloadStatus]);
    expect(variants(emptyChildRoot)).toEqual([
      [anchorRoot, PayloadStatus.FULL],
      [fullChildRoot, PayloadStatus.EMPTY],
    ]);
    expect(variants(fullChildRoot)).toEqual([
      [emptyChildRoot, PayloadStatus.EMPTY],
      [anchorRoot, PayloadStatus.EMPTY],
    ]);
  });

  it("lists the previous finalized block's losing FULL after a prune", () => {
    const forkChoice = newForkChoice();
    forkChoice.setPruneThreshold(0);
    const finalizedRoot = importBlock(forkChoice, genesisSlot + 1, genesisRoot);
    deliverPayload(forkChoice, finalizedRoot, new Uint8Array(32).fill(genesisSlot + 1));
    const childRoot = importBlock(forkChoice, genesisSlot + 2, fromHexString(finalizedRoot));
    const finalized = {epoch: 1, root: fromHexString(finalizedRoot)};
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH);
    const nextFinalizedRoot = importBlock(
      forkChoice,
      2 * SLOTS_PER_EPOCH,
      fromHexString(childRoot),
      stateWith(finalized, finalized)
    );
    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(finalizedRoot);
    expect(forkChoice.prune(finalizedRoot).map((b) => b.blockRoot)).toContain(getBlockRoot(genesisSlot));

    const {nonAncestors} = forkChoice.getAllAncestorAndNonAncestorBlocksDefaultStatus(nextFinalizedRoot);
    expect(nonAncestors.map((b) => [b.blockRoot, b.payloadStatus])).toEqual([[finalizedRoot, PayloadStatus.FULL]]);
  });

  it("still lists the blocks of a later finalization after pruning for a lagging archive job", () => {
    const forkChoice = newForkChoice();
    forkChoice.setPruneThreshold(0);
    forkChoice.updateTime(3 * SLOTS_PER_EPOCH);
    const first = importBlock(forkChoice, SLOTS_PER_EPOCH, genesisRoot);
    const orphan = importBlock(forkChoice, SLOTS_PER_EPOCH + 1, fromHexString(first));
    const firstFinalized = {epoch: 1, root: fromHexString(first)};
    const second = importBlock(
      forkChoice,
      2 * SLOTS_PER_EPOCH,
      fromHexString(first),
      stateWith(firstFinalized, firstFinalized)
    );
    const secondFinalized = {epoch: 2, root: fromHexString(second)};
    importBlock(forkChoice, 3 * SLOTS_PER_EPOCH, fromHexString(second), stateWith(secondFinalized, secondFinalized));
    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(second);

    const pruneRoots = (root: RootHex) => new Set(forkChoice.prune(root).map((b) => b.blockRoot));
    expect(pruneRoots(first)).toEqual(new Set([getBlockRoot(genesisSlot)]));
    const {ancestors, nonAncestors} = forkChoice.getAllAncestorAndNonAncestorBlocksDefaultStatus(second);
    expect(ancestors.map((b) => b.blockRoot)).toEqual([second, first]);
    expect(nonAncestors.map((b) => b.blockRoot)).toEqual([orphan]);

    expect(pruneRoots(second)).toEqual(new Set([first, orphan]));
  });
});
