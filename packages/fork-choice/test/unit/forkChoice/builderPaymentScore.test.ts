import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {EFFECTIVE_BALANCE_INCREMENT} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  ExecutionStatus,
  ForkChoice,
  IForkChoice,
  IForkChoiceStore,
  NativeForkChoice,
  PayloadStatus,
  ProtoArray,
  UpdateHeadOpt,
} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {
  BALANCE_INCREMENT,
  VALIDATOR_COUNT,
  genesisSlot,
  gloasConfig,
  makeStore,
  toProtoBlock,
} from "./proposerHeadTestUtils.js";

const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
const genesisCheckpoint = {epoch: 0, root: genesisRoot};
const anchorPayload = new Uint8Array(32).fill(0x22);
const anchorParentPayload = new Uint8Array(32).fill(0x33);
const anchorBlock = toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
  parentBlockHash: toRootHex(anchorParentPayload),
  executionPayloadBlockHash: toRootHex(anchorParentPayload),
  executionStatus: ExecutionStatus.Syncing,
  payloadStatus: PayloadStatus.PENDING,
});

const implementations: [string, (store: IForkChoiceStore) => IForkChoice][] = [
  [
    "ForkChoice",
    (store) =>
      new ForkChoice(gloasConfig, store, ProtoArray.initialize(anchorBlock, genesisSlot), VALIDATOR_COUNT, null),
  ],
  [
    "NativeForkChoice",
    (store) =>
      new NativeForkChoice(
        gloasConfig,
        store,
        {
          block: anchorBlock,
          stateSlot: genesisSlot,
          genesisTime: 0,
          genesisValidatorsRoot: new Uint8Array(32),
          justifiedCheckpoint: genesisCheckpoint,
          finalizedCheckpoint: genesisCheckpoint,
          payloadBlockHash: anchorPayload,
          bidParentBlockHash: anchorParentPayload,
        },
        null
      ),
  ],
];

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

describe.each(implementations)("%s builder payment score", (_, createForkChoice) => {
  it("scores the PENDING node of a block in Gwei with only the votes of its own slot", () => {
    const store = makeStore();
    const slot = store.currentSlot;
    const forkChoice = createForkChoice(store);
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = slot;
    block.parentRoot = genesisRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(slot);
    forkChoice.onBlock(block, state, 0, 0, slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available);
    const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block);
    const vote = (attestationSlot: number, validators: number[]): void =>
      forkChoice.onAttestation(
        {
          attestingIndices: validators,
          data: {
            slot: attestationSlot,
            index: 0,
            beaconBlockRoot: blockRoot,
            source: genesisCheckpoint,
            target: genesisCheckpoint,
          },
          signature: new Uint8Array(96),
        },
        "",
        true
      );

    const sameSlotVoters = 20;
    vote(
      slot,
      Array.from({length: sameSlotVoters}, (_, i) => i)
    );
    forkChoice.updateTime(slot + 1);
    vote(
      slot + 1,
      Array.from({length: VALIDATOR_COUNT - sameSlotVoters}, (_, i) => sameSlotVoters + i)
    );
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});

    const node = forkChoice.getAncestor(toRootHex(blockRoot), slot);
    expect(node.payloadStatus).toBe(PayloadStatus.PENDING);
    expect(node.attestationScore).toBe(
      BigInt(sameSlotVoters * BALANCE_INCREMENT) * BigInt(EFFECTIVE_BALANCE_INCREMENT)
    );
    expect(forkChoice.getJustifiedTotalBalanceIncrements()).toBe(VALIDATOR_COUNT * BALANCE_INCREMENT);
  });
});
