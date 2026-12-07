import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice, PayloadStatus} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {
  VALIDATOR_COUNT,
  genesisEpoch,
  genesisSlot,
  gloasConfig,
  makeStore,
  toProtoBlock,
} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice isDescendant", () => {
  const jSlot = genesisSlot;
  const bSlot = genesisSlot + 1;
  const jRoot = fromHexString(getBlockRoot(jSlot));
  const jCheckpoint = {epoch: genesisEpoch, root: jRoot};
  const anchorPayload = new Uint8Array(32).fill(0x22);
  const anchorParentPayload = new Uint8Array(32).fill(0x33);
  const bPayload = new Uint8Array(32).fill(0x11);

  it("compares payload status variants of the same root", () => {
    const store = makeStore();
    store.currentSlot = bSlot;
    const forkChoice = new NativeForkChoice(
      gloasConfig,
      store,
      {
        block: toProtoBlock(jSlot, toRootHex(new Uint8Array(32)), true, {
          parentBlockHash: toRootHex(anchorParentPayload),
          executionPayloadBlockHash: toRootHex(anchorParentPayload),
          executionStatus: ExecutionStatus.Syncing,
          payloadStatus: PayloadStatus.PENDING,
        }),
        stateSlot: jSlot,
        genesisTime: 0,
        genesisValidatorsRoot: new Uint8Array(32),
        justifiedCheckpoint: jCheckpoint,
        finalizedCheckpoint: jCheckpoint,
        payloadBlockHash: anchorPayload,
        bidParentBlockHash: anchorParentPayload,
      },
      null
    );
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = bSlot;
    block.parentRoot = jRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = bPayload;
    const state = {
      currentJustifiedCheckpoint: jCheckpoint,
      finalizedCheckpoint: jCheckpoint,
      computeUnrealizedCheckpoints: () => ({justifiedCheckpoint: jCheckpoint, finalizedCheckpoint: jCheckpoint}),
      getBlockRootAtSlot: () => jRoot,
      validatorCount: VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;
    const bRoot = forkChoice.onBlock(
      block,
      state,
      0,
      0,
      bSlot,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    ).blockRoot;

    const {PENDING, EMPTY, FULL} = PayloadStatus;
    // ancestor status, descendant status, isDescendant
    const assertions: [PayloadStatus, PayloadStatus, boolean][] = [
      [PENDING, PENDING, true],
      [PENDING, EMPTY, true],
      [EMPTY, EMPTY, true],
      [EMPTY, PENDING, false],
      // The FULL variant does not exist before the payload is revealed
      [PENDING, FULL, false],
      [FULL, FULL, false],
    ];
    for (const [ancestorStatus, descendantStatus, isDescendant] of assertions) {
      expect(forkChoice.isDescendant(bRoot, ancestorStatus, bRoot, descendantStatus)).toBeWithMessage(
        isDescendant,
        `ancestor=${ancestorStatus} descendant=${descendantStatus} before payload`
      );
    }

    forkChoice.onExecutionPayload(
      bRoot,
      toRootHex(bPayload),
      bSlot,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );

    const assertionsWithPayload: [PayloadStatus, PayloadStatus, boolean][] = [
      [PENDING, FULL, true],
      [FULL, FULL, true],
      [FULL, PENDING, false],
      [EMPTY, FULL, false],
      [FULL, EMPTY, false],
    ];
    for (const [ancestorStatus, descendantStatus, isDescendant] of assertionsWithPayload) {
      expect(forkChoice.isDescendant(bRoot, ancestorStatus, bRoot, descendantStatus)).toBeWithMessage(
        isDescendant,
        `ancestor=${ancestorStatus} descendant=${descendantStatus} after payload`
      );
    }
  });
});
