import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {Slot, gloas, phase0, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {NotReorgedReason} from "../../../src/forkChoice/interface.js";
import {
  ExecutionStatus,
  ForkChoiceOpts,
  NativeForkChoice,
  PayloadStatus,
  ProtoBlock,
  UpdateHeadOpt,
} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {
  VALIDATOR_COUNT,
  genesisSlot,
  gloasConfig,
  makeStore,
  mockState,
  toProtoBlock,
} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice getProposerHead", () => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorPayload = new Uint8Array(32).fill(0x22);
  const anchorParentPayload = new Uint8Array(32).fill(0x33);

  function gloasBlock(slot: Slot, parentRoot: Uint8Array) {
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = slot;
    block.parentRoot = parentRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(slot);
    return block;
  }

  function stateWithUnrealizedJustified(justified: phase0.Checkpoint): IBeaconStateView {
    return {
      currentJustifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
      computeUnrealizedCheckpoints: () => ({justifiedCheckpoint: justified, finalizedCheckpoint: genesisCheckpoint}),
      getBlockRootAtSlot: () => genesisRoot,
      validatorCount: VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;
  }

  function createForkChoice(
    currentSlot: Slot,
    config = gloasConfig,
    store = makeStore(),
    opts: ForkChoiceOpts = {}
  ): NativeForkChoice {
    store.currentSlot = currentSlot;
    return new NativeForkChoice(
      config,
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
      null,
      {proposerBoostReorg: true, ...opts}
    );
  }

  it("brings fork choice to the proposal slot before reading the store", () => {
    const forkChoice = createForkChoice(SLOTS_PER_EPOCH);

    // J justifies itself, which the store realizes at the next epoch start
    const justifiedBlock = gloasBlock(SLOTS_PER_EPOCH, genesisRoot);
    const justifiedRoot = toRootHex(ssz.gloas.BeaconBlock.hashTreeRoot(justifiedBlock));
    const head = forkChoice.onBlock(
      justifiedBlock,
      stateWithUnrealizedJustified({epoch: 1, root: fromHexString(justifiedRoot)}),
      0,
      0,
      SLOTS_PER_EPOCH,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH - 1);
    expect(forkChoice.getJustifiedCheckpoint().epoch).toBe(0);

    forkChoice.getProposerHead(head, 0, 2 * SLOTS_PER_EPOCH);
    expect(forkChoice.getTime()).toBe(2 * SLOTS_PER_EPOCH);
    expect(forkChoice.getJustifiedCheckpoint()).toEqual({
      epoch: 1,
      root: fromHexString(justifiedRoot),
      rootHex: justifiedRoot,
    });
  });
  it("judges a proposal a slot late as late, without ticking the store into the next slot", () => {
    const forkChoice = createForkChoice(genesisSlot + 1);
    const head = forkChoice.onBlock(
      gloasBlock(genesisSlot + 1, genesisRoot),
      stateWithUnrealizedJustified(genesisCheckpoint),
      gloasConfig.SLOT_DURATION_MS - 1,
      0,
      genesisSlot + 1,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    const proposalSlot = genesisSlot + 2;

    const {notReorgedReason} = forkChoice.getProposerHead(head, gloasConfig.SLOT_DURATION_MS, proposalSlot);
    expect(notReorgedReason).toBe(NotReorgedReason.NotProposingOnTime);
  });
  it("keeps the head when an equivocator is known and the head state is gone", () => {
    const forkChoice = createForkChoice(genesisSlot + 1);
    const head = forkChoice.onBlock(
      gloasBlock(genesisSlot + 1, genesisRoot),
      stateWithUnrealizedJustified(genesisCheckpoint),
      gloasConfig.SLOT_DURATION_MS - 1,
      0,
      genesisSlot + 1,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [0];
    slashing.attestation2.attestingIndices = [0];
    slashing.attestation2.data.beaconBlockRoot = new Uint8Array(32).fill(1);
    forkChoice.onAttesterSlashing(slashing);

    const {proposerHead, notReorgedReason} = forkChoice.getProposerHead(head, 0, genesisSlot + 2);
    expect(proposerHead.blockRoot).toBe(head.blockRoot);
    expect(notReorgedReason).toBe(NotReorgedReason.HeadStateNotAvailable);
  });
  it.each([
    {name: "a slashed member of the justified core", core: [0], reason: NotReorgedReason.HeadBlockNotWeak},
    {name: "a validator outside the justified core", core: [1], reason: NotReorgedReason.ParentBlockNotStrong},
  ])("izar: weighs the head with an equivocator that is $name", ({core, reason}) => {
    const izarConfig = createChainForkConfig({...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0});
    // Validator 0 has no justified balance and equivocates
    const store = makeStore({
      state: {...mockState(), forkName: ForkName.izar} as IBeaconStateView,
      core: Uint32Array.from(core),
    });
    store.justified.balances[0] = 0;
    const forkChoice = createForkChoice(genesisSlot + 1, izarConfig, store);
    const block = ssz.izar.BeaconBlock.defaultValue();
    block.slot = genesisSlot + 1;
    block.parentRoot = genesisRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
    const head = forkChoice.onBlock(
      block as unknown as gloas.BeaconBlock,
      stateWithUnrealizedJustified(genesisCheckpoint),
      izarConfig.SLOT_DURATION_MS - 1,
      0,
      genesisSlot + 1,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [0];
    slashing.attestation2.attestingIndices = [0];
    slashing.attestation2.data.beaconBlockRoot = new Uint8Array(32).fill(1);
    forkChoice.onAttesterSlashing(slashing);

    expect(forkChoice.getProposerHead(head, 0, genesisSlot + 2).notReorgedReason).toBe(reason);
  });
  it("applies votes queued for the previous slot before choosing the proposer head", () => {
    const forkChoice = createForkChoice(genesisSlot + 1);
    const state = stateWithUnrealizedJustified(genesisCheckpoint);
    const blockA = gloasBlock(genesisSlot + 1, genesisRoot);
    const blockB = gloasBlock(genesisSlot + 1, genesisRoot);
    blockB.proposerIndex = 1;
    for (const block of [blockA, blockB]) {
      forkChoice.onBlock(block, state, 0, 0, block.slot, ExecutionStatus.Syncing, DataAvailabilityStatus.Available);
    }
    const rootA = ssz.gloas.BeaconBlock.hashTreeRoot(blockA);
    const rootB = ssz.gloas.BeaconBlock.hashTreeRoot(blockB);
    const votedRoot = forkChoice.updateHead().blockRoot === toRootHex(rootA) ? rootB : rootA;
    forkChoice.onAttestation(
      {
        attestingIndices: Array.from({length: VALIDATOR_COUNT}, (_, i) => i),
        data: {
          slot: genesisSlot + 1,
          index: 0,
          beaconBlockRoot: votedRoot,
          source: genesisCheckpoint,
          target: genesisCheckpoint,
        },
        signature: new Uint8Array(96),
      },
      "",
      false
    );

    const {head} = forkChoice.updateAndGetHead({
      mode: UpdateHeadOpt.GetProposerHead,
      msFromSlot: 0,
      slot: genesisSlot + 2,
    });
    expect(head.blockRoot).toBe(toRootHex(votedRoot));
  });
  it("applies the adversarial last-slot parent override in active slots only", () => {
    const proposalSlot = SLOTS_PER_EPOCH - 1;
    const forkChoice = createForkChoice(proposalSlot - 2, gloasConfig, makeStore(), {
      adversarialReorgBuildOnParentInLastSlot: true,
    });
    const state = stateWithUnrealizedJustified(genesisCheckpoint);
    const parentBlock = gloasBlock(proposalSlot - 2, genesisRoot);
    const parent = forkChoice.onBlock(
      parentBlock,
      state,
      0,
      0,
      proposalSlot - 2,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    forkChoice.updateTime(proposalSlot - 1);
    const head = forkChoice.onBlock(
      gloasBlock(proposalSlot - 1, ssz.gloas.BeaconBlock.hashTreeRoot(parentBlock)),
      state,
      0,
      0,
      proposalSlot - 1,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );

    const {proposerHead, notReorgedReason} = forkChoice.getProposerHead(head, 0, proposalSlot);
    expect(proposerHead.blockRoot).toBe(parent.blockRoot);
    expect(notReorgedReason).toBeUndefined();

    Object.assign(forkChoice["opts"] as object, {adversarialActiveSlots: {from: 0, to: proposalSlot - 1}});
    expect(forkChoice.getProposerHead(head, 0, proposalSlot).proposerHead.blockRoot).toBe(head.blockRoot);
  });
  it("reorgs the parent payload in active slots only", () => {
    const activeSlot = genesisSlot + 3;
    const forkChoice = createForkChoice(genesisSlot + 1, gloasConfig, makeStore(), {
      adversarialActiveSlots: {from: activeSlot, to: activeSlot},
      adversarialReorgBuildOnEmpty: true,
    });
    const block = gloasBlock(genesisSlot + 1, genesisRoot);
    const {blockRoot, executionPayloadBlockHash} = forkChoice.onBlock(
      block,
      stateWithUnrealizedJustified(genesisCheckpoint),
      0,
      0,
      genesisSlot + 1,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    forkChoice.onExecutionPayload(
      blockRoot,
      executionPayloadBlockHash as string,
      genesisSlot + 1,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );
    const full = forkChoice.getBlockHex(blockRoot, PayloadStatus.FULL) as ProtoBlock;
    const empty = forkChoice.getBlockHex(blockRoot, PayloadStatus.EMPTY) as ProtoBlock;

    expect(forkChoice.shouldBuildOnFull(full, activeSlot)).toBe(false);
    expect(forkChoice.isAdversarialBuildOnEmpty(full, activeSlot)).toBe(true);
    // The honest rule builds on EMPTY here as well
    expect(forkChoice.isAdversarialBuildOnEmpty(empty, activeSlot)).toBe(false);
    expect(forkChoice.shouldBuildOnFull(full, activeSlot + 1)).toBe(true);
    expect(forkChoice.isAdversarialBuildOnEmpty(full, activeSlot + 1)).toBe(false);
  });
});
