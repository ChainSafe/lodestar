import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {RootHex, Slot, phase0, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  ExecutionStatus,
  ForkChoice,
  IForkChoice,
  NativeForkChoice,
  PayloadStatus,
  ProtoArray,
} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe.each(["ForkChoice", "NativeForkChoice"])("%s prune", (name) => {
  const genesisRootHex = getBlockRoot(genesisSlot);
  const genesisCheckpoint = {epoch: 0, root: fromHexString(genesisRootHex)};
  const anchorPayload = new Uint8Array(32).fill(0x22);

  function newForkChoice(): IForkChoice {
    const anchor = toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
      parentBlockHash: toRootHex(anchorPayload),
      executionPayloadBlockHash: toRootHex(anchorPayload),
      payloadStatus: PayloadStatus.PENDING,
    });
    if (name === "ForkChoice") {
      const protoArray = ProtoArray.initialize(anchor, genesisSlot);
      return new ForkChoice(gloasConfig, makeStore(), protoArray, VALIDATOR_COUNT, null);
    }
    return new NativeForkChoice(
      gloasConfig,
      makeStore(),
      {
        block: anchor,
        stateSlot: genesisSlot,
        genesisTime: 0,
        genesisValidatorsRoot: new Uint8Array(32),
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        payloadBlockHash: new Uint8Array(32).fill(0x33),
        bidParentBlockHash: anchorPayload,
      },
      null
    );
  }

  /** Every block has proposer 0 and hangs from its parent's EMPTY variant */
  function importBlock(
    forkChoice: IForkChoice,
    slot: Slot,
    parentRoot: RootHex,
    finalized: phase0.Checkpoint = genesisCheckpoint
  ): RootHex {
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = slot;
    block.parentRoot = fromHexString(parentRoot);
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(slot);
    const state = {
      currentJustifiedCheckpoint: finalized,
      finalizedCheckpoint: finalized,
      computeUnrealizedCheckpoints: () => ({justifiedCheckpoint: finalized, finalizedCheckpoint: finalized}),
      getBlockRootAtSlot: () => block.parentRoot,
      validatorCount: VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;
    return forkChoice.onBlock(
      block,
      state,
      0,
      0,
      forkChoice.getTime(),
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    ).blockRoot;
  }

  const headSlot = 4 * SLOTS_PER_EPOCH - 1;

  /** Finalizes two checkpoints in the slot of the head, which has a conflicting block by the same proposer */
  function setup() {
    const forkChoice = newForkChoice();
    forkChoice.updateTime(headSlot);
    const conflicting = importBlock(forkChoice, headSlot, genesisRootHex);
    const first = importBlock(forkChoice, SLOTS_PER_EPOCH, genesisRootHex);
    const second = importBlock(forkChoice, 2 * SLOTS_PER_EPOCH, first);
    const parent = importBlock(forkChoice, headSlot - 1, second, {epoch: 1, root: fromHexString(first)});
    const head = importBlock(forkChoice, headSlot, parent, {epoch: 2, root: fromHexString(second)});
    expect(forkChoice.getFinalizedCheckpoint().rootHex).toBe(second);
    return {forkChoice, conflicting, first, second, head};
  }

  const isEquivocation = (forkChoice: IForkChoice, root: RootHex): boolean => {
    const block = forkChoice.getBlockHexDefaultStatus(root);
    if (block === null) throw Error(`No block for root ${root}`);
    return forkChoice.isProposerEquivocation(block);
  };

  it("keeps a conflicting proposal while it can prove an equivocation", () => {
    const {forkChoice, conflicting, second, head} = setup();

    for (const slot of [headSlot, headSlot + 1]) {
      forkChoice.updateTime(slot);
      expect(forkChoice.prune(second), `pruned at slot ${slot}`).toEqual([]);
      expect(isEquivocation(forkChoice, head), `equivocation at slot ${slot}`).toBe(true);
    }

    forkChoice.updateTime(headSlot + 2);
    expect(forkChoice.prune(second).map((block) => block.blockRoot)).toContain(conflicting);
    expect(forkChoice.hasBlockHexUnsafe(conflicting)).toBe(false);
    expect(forkChoice.hasBlockHexUnsafe(second)).toBe(true);
    expect(isEquivocation(forkChoice, head)).toBe(false);
  });

  it("prunes no further than the root of a lagging archive job", () => {
    const {forkChoice, first, second, head} = setup();
    forkChoice.updateTime(headSlot + 2);

    expect(forkChoice.prune(first).map((block) => block.blockRoot)).toContain(genesisRootHex);
    expect(forkChoice.hasBlockHexUnsafe(first)).toBe(true);

    expect(forkChoice.prune(second).map((block) => block.blockRoot)).toContain(first);
    expect(forkChoice.hasBlockHexUnsafe(second)).toBe(true);
    expect(forkChoice.hasBlockHexUnsafe(head)).toBe(true);
  });
});
