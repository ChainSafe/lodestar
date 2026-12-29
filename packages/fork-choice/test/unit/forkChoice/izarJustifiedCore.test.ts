import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {BeaconBlock, Slot, phase0, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  ExecutionStatus,
  ForkChoice,
  ForkChoiceStore,
  IForkChoiceStore,
  NativeForkChoice,
  PayloadStatus,
  ProtoArray,
  ProtoBlock,
} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {
  BALANCE_INCREMENT,
  VALIDATOR_COUNT,
  genesisSlot,
  gloasConfig,
  mockState,
  toProtoBlock,
} from "./proposerHeadTestUtils.js";

const config = createChainForkConfig({...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0});
const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
const genesisCheckpoint = {epoch: 0, root: genesisRoot};
const parentPayload = new Uint8Array(32).fill(0x33);
const genesisBlock = toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
  parentBlockHash: toRootHex(parentPayload),
  executionPayloadBlockHash: toRootHex(parentPayload),
  payloadStatus: PayloadStatus.PENDING,
});
const opts = {proposerBoost: true, proposerBoostReorg: true};

function createProtoArrayForkChoice(store: IForkChoiceStore): ForkChoice {
  return new ForkChoice(config, store, ProtoArray.initialize(genesisBlock, genesisSlot), VALIDATOR_COUNT, null, opts);
}

function createNativeForkChoice(store: IForkChoiceStore): NativeForkChoice {
  const anchor = {
    block: genesisBlock,
    stateSlot: genesisSlot,
    genesisTime: 0,
    genesisValidatorsRoot: new Uint8Array(32),
    justifiedCheckpoint: genesisCheckpoint,
    finalizedCheckpoint: genesisCheckpoint,
    payloadBlockHash: new Uint8Array(32).fill(0x22),
    bidParentBlockHash: parentPayload,
  };
  return new NativeForkChoice(config, store, anchor, null, opts);
}

describe.each([
  {name: "proto-array", create: createProtoArrayForkChoice},
  {name: "native", create: createNativeForkChoice},
])("Forkchoice / izar justified core, $name", ({create}) => {
  /**
   * Epoch 1 is the justified one, epoch 4 becomes it at the epoch start after the head. Validator 0 is slashed in the
   * state of epoch 1, and equivocates.
   */
  function getProposerHead(core: number[], justifiedAt: "block" | "epoch start"): {isReorged: boolean} {
    const blockState = {...mockState(), forkName: ForkName.izar} as IBeaconStateView;
    const store = new ForkChoiceStore(
      genesisSlot,
      genesisCheckpoint,
      genesisCheckpoint,
      null,
      {balances: new Uint16Array(VALIDATOR_COUNT).fill(BALANCE_INCREMENT)},
      ({epoch}) => {
        const balances = new Uint16Array(VALIDATOR_COUNT).fill(BALANCE_INCREMENT);
        balances[0] = 0;
        return {balances, core: Uint32Array.from(epoch === 1 ? core : [])};
      },
      // Checkpoint states are not in memory
      ({checkpoint}) => (checkpoint ? null : blockState)
    );
    const forkChoice = create(store);

    function importBlock(
      slot: Slot,
      parentRoot: Uint8Array,
      justified: phase0.Checkpoint,
      getUnrealizedJustified: (root: Uint8Array) => phase0.Checkpoint = () => justified,
      graffiti = 0
    ): Uint8Array {
      const block = ssz.izar.BeaconBlock.defaultValue();
      block.slot = slot;
      block.parentRoot = parentRoot;
      block.body.graffiti.fill(graffiti);
      block.body.signedExecutionPayloadBid.message.parentBlockHash = parentPayload;
      const root = ssz.izar.BeaconBlock.hashTreeRoot(block);
      const state = {
        currentJustifiedCheckpoint: justified,
        finalizedCheckpoint: genesisCheckpoint,
        computeUnrealizedCheckpoints: () => ({
          justifiedCheckpoint: getUnrealizedJustified(root),
          finalizedCheckpoint: genesisCheckpoint,
        }),
        getBlockRootAtSlot: () => parentRoot,
        validatorCount: VALIDATOR_COUNT,
      } as unknown as IBeaconStateView;
      forkChoice.updateTime(slot);
      const izarBlock = block as unknown as BeaconBlock;
      const lateMs = config.SLOT_DURATION_MS - 1;
      forkChoice.onBlock(izarBlock, state, lateMs, 0, slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available);
      return root;
    }

    const justifiedRoot = importBlock(SLOTS_PER_EPOCH, genesisRoot, genesisCheckpoint, (root) =>
      justifiedAt === "epoch start" ? {epoch: 1, root} : genesisCheckpoint
    );
    const justified = {epoch: 1, root: justifiedRoot};
    // The proposer of the head slot equivocates, so its head is reorged if weak, however long ago finality was
    const headSlot = 4 * SLOTS_PER_EPOCH + 2;
    const parentRoot = importBlock(headSlot - 1, justifiedRoot, justified);
    for (const graffiti of [1, 2]) {
      importBlock(headSlot, parentRoot, justified, () => ({epoch: 4, root: justifiedRoot}), graffiti);
    }
    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [0];
    slashing.attestation2.attestingIndices = [0];
    slashing.attestation2.data.beaconBlockRoot = new Uint8Array(32).fill(1);
    forkChoice.onAttesterSlashing(slashing);

    forkChoice.updateTime(headSlot + 1);
    expect(forkChoice.getJustifiedCheckpoint().rootHex).toBe(toRootHex(justifiedRoot));
    const head: ProtoBlock = forkChoice.updateHead();
    expect(head.slot).toBe(headSlot);
    const {proposerHead} = forkChoice.getProposerHead(head, 0, headSlot + 1);
    return {isReorged: proposerHead.blockRoot === toRootHex(parentRoot)};
  }

  it.each(["block", "epoch start"] as const)(
    "outlives the state of a checkpoint justified at a new %s",
    (justifiedAt) => {
      expect(getProposerHead([0, 1], justifiedAt)).toEqual({isReorged: false});
      expect(getProposerHead([1], justifiedAt)).toEqual({isReorged: true});
    }
  );
});
