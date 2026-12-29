import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {EFFECTIVE_BALANCE_INCREMENT, ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView, computeEpochAtSlot} from "@lodestar/state-transition";
import {BeaconBlock, RootHex, Slot, phase0, ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {
  ExecutionStatus,
  ForkChoice,
  ForkChoiceStore,
  IForkChoiceStore,
  NativeForkChoice,
  PayloadStatus,
  ProtoArray,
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

const forkEpoch = 3;
const forkSlot = forkEpoch * SLOTS_PER_EPOCH;
const config = createChainForkConfig({...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: forkEpoch});
const genesisRoot = getBlockRoot(genesisSlot);
const genesisCheckpoint = {epoch: 0, root: fromHexString(genesisRoot)};
const parentPayload = new Uint8Array(32).fill(0x33);
const genesisBlock = toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
  parentBlockHash: toRootHex(parentPayload),
  executionPayloadBlockHash: toRootHex(parentPayload),
  payloadStatus: PayloadStatus.PENDING,
});
const opts = {proposerBoost: true, proposerBoostReorg: true};

const validators = Array.from({length: VALIDATOR_COUNT}, (_, i) => i);
const core = validators.slice(20);
const nonCore = validators.slice(0, 20);
const allBalances = new Uint16Array(VALIDATOR_COUNT).fill(BALANCE_INCREMENT);
const forkBalances = {
  balances: allBalances.map((increment, i) => (core.includes(i) ? increment : 0)),
  core: Uint32Array.from(core),
};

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
])("Forkchoice / justified balances at the izar fork, $name", ({create}) => {
  function setup() {
    const store = new ForkChoiceStore(
      genesisSlot,
      genesisCheckpoint,
      genesisCheckpoint,
      null,
      {balances: allBalances},
      () => ({balances: allBalances}),
      ({checkpoint}) => (checkpoint ? null : ({...mockState(), forkName: ForkName.heze} as IBeaconStateView))
    );
    const forkChoice: ForkChoice | NativeForkChoice = create(store);

    function importBlock(
      slot: Slot,
      parentRoot: RootHex,
      unrealizedJustified: phase0.Checkpoint = genesisCheckpoint,
      {justified = genesisCheckpoint, isTimely = false, graffiti = 0} = {}
    ): RootHex {
      const type = slot < forkSlot ? ssz.heze.BeaconBlock : ssz.izar.BeaconBlock;
      const block = type.defaultValue() as BeaconBlock<ForkName.heze>;
      block.slot = slot;
      block.parentRoot = fromHex(parentRoot);
      block.body.graffiti.fill(graffiti);
      block.body.signedExecutionPayloadBid.message.parentBlockHash = parentPayload;
      const state = {
        currentJustifiedCheckpoint: justified,
        finalizedCheckpoint: genesisCheckpoint,
        computeUnrealizedCheckpoints: () => ({
          justifiedCheckpoint: unrealizedJustified,
          finalizedCheckpoint: genesisCheckpoint,
        }),
        getBlockRootAtSlot: () => fromHex(parentRoot),
        validatorCount: VALIDATOR_COUNT,
      } as unknown as IBeaconStateView;
      const currentSlot = Math.max(slot, forkChoice.getTime());
      forkChoice.updateTime(currentSlot);
      return forkChoice.onBlock(
        block,
        state,
        isTimely ? 0 : config.SLOT_DURATION_MS - 1,
        0,
        currentSlot,
        ExecutionStatus.Syncing,
        DataAvailabilityStatus.Available
      ).blockRoot;
    }

    function vote(slot: Slot, root: RootHex, attestingIndices: number[]): void {
      const target = {epoch: computeEpochAtSlot(slot), root: fromHex(justifiedRoot)};
      const data = {slot, index: 0, beaconBlockRoot: fromHex(root), source: genesisCheckpoint, target};
      forkChoice.onAttestation({attestingIndices, data, signature: new Uint8Array(96)}, root);
    }

    // Two branches of the last epoch before the fork, voted by the validators outside and inside the core
    const justifiedRoot = importBlock(SLOTS_PER_EPOCH, genesisRoot);
    function importBranches(unrealizedJustified?: phase0.Checkpoint): {nonCoreRoot: RootHex; coreRoot: RootHex} {
      const slot = 2 * SLOTS_PER_EPOCH + 1;
      const nonCoreRoot = importBlock(slot, justifiedRoot, unrealizedJustified);
      const coreRoot = importBlock(slot + 1, justifiedRoot, unrealizedJustified);
      vote(slot, nonCoreRoot, nonCore);
      vote(slot + 1, coreRoot, core);
      forkChoice.updateTime(forkSlot - 1);
      return {nonCoreRoot, coreRoot};
    }
    /** The weight in effective balance increments */
    function weightOf(root: RootHex): number {
      const node = forkChoice.getAllNodes().find(({blockRoot}) => blockRoot === root);
      return Number(node?.weight) / EFFECTIVE_BALANCE_INCREMENT;
    }

    return {forkChoice, importBlock, vote, importBranches, weightOf, justifiedRoot};
  }

  it.each([1, 2])("counts the core from the first tick of the fork, justified epoch %i", (epoch) => {
    const {forkChoice, importBranches, weightOf, justifiedRoot} = setup();
    const {nonCoreRoot, coreRoot} = importBranches({epoch, root: fromHex(justifiedRoot)});
    forkChoice.setIzarForkBalances(justifiedRoot, forkBalances);
    expect(forkChoice.updateHead().blockRoot).toBe(nonCoreRoot);

    forkChoice.updateTime(forkSlot);
    expect(forkChoice.getJustifiedCheckpoint()).toMatchObject({epoch, rootHex: justifiedRoot});
    expect(forkChoice.getHead().blockRoot).toBe(coreRoot);
    expect(weightOf(nonCoreRoot)).toBe(0);
    expect(weightOf(coreRoot)).toBe(core.length * BALANCE_INCREMENT);
  });

  it("counts all validators until the fork if the checkpoint is already justified", () => {
    const {forkChoice, importBlock, importBranches, justifiedRoot} = setup();
    const justified = {epoch: 1, root: fromHex(justifiedRoot)};
    const {nonCoreRoot, coreRoot} = importBranches(justified);
    const justifyingRoot = importBlock(2 * SLOTS_PER_EPOCH + 3, coreRoot, justified, {justified});
    expect(forkChoice.getJustifiedCheckpoint()).toMatchObject({epoch: 1, rootHex: justifiedRoot});
    forkChoice.setIzarForkBalances(justifiedRoot, forkBalances);
    expect(forkChoice.updateHead().blockRoot).toBe(nonCoreRoot);

    forkChoice.updateTime(forkSlot);
    expect(forkChoice.updateHead().blockRoot).toBe(justifyingRoot);
  });

  it("counts the core once its balances are set during the fork, for the proposer boost too", () => {
    const {forkChoice, importBlock, importBranches, justifiedRoot, weightOf} = setup();
    const justified = {epoch: 2, root: fromHex(justifiedRoot)};
    const {nonCoreRoot, coreRoot} = importBranches(justified);
    const boostedRoot = importBlock(forkSlot + 1, coreRoot, justified, {justified, isTimely: true});
    const boostOf = (validatorCount: number): number =>
      ((validatorCount * BALANCE_INCREMENT) / SLOTS_PER_EPOCH) * (config.PROPOSER_SCORE_BOOST / 100);
    expect(forkChoice.updateHead().blockRoot).toBe(nonCoreRoot);
    expect(weightOf(boostedRoot)).toBe(boostOf(VALIDATOR_COUNT));

    forkChoice.setIzarForkBalances(justifiedRoot, forkBalances);
    expect(forkChoice.updateHead().blockRoot).toBe(boostedRoot);
    expect(weightOf(boostedRoot)).toBe(boostOf(core.length));
  });

  it("counts the core when a late block justifies the checkpoint during the fork", () => {
    const {forkChoice, importBlock, importBranches, justifiedRoot, weightOf} = setup();
    const {nonCoreRoot, coreRoot} = importBranches();
    forkChoice.setIzarForkBalances(justifiedRoot, forkBalances);
    forkChoice.updateTime(forkSlot);
    // Genesis is still justified, with its own balances
    expect(forkChoice.updateHead().blockRoot).toBe(nonCoreRoot);

    const lateRoot = importBlock(forkSlot - 1, coreRoot, {epoch: 2, root: fromHex(justifiedRoot)});
    expect(forkChoice.updateHead().blockRoot).toBe(lateRoot);
    expect(forkChoice.getJustifiedCheckpoint()).toMatchObject({epoch: 2, rootHex: justifiedRoot});
    expect(weightOf(nonCoreRoot)).toBe(0);
  });

  it("keeps the balances of the same block justified in an epoch of the fork", () => {
    const {forkChoice, importBlock, vote, justifiedRoot, weightOf} = setup();
    const headRoot = importBlock(forkSlot + 1, justifiedRoot, {epoch: forkEpoch, root: fromHex(justifiedRoot)});
    vote(forkSlot + 1, headRoot, nonCore);
    forkChoice.setIzarForkBalances(justifiedRoot, forkBalances);
    forkChoice.updateTime(forkSlot + SLOTS_PER_EPOCH);
    expect(forkChoice.getJustifiedCheckpoint()).toMatchObject({epoch: forkEpoch, rootHex: justifiedRoot});
    expect(weightOf(headRoot)).toBe(nonCore.length * BALANCE_INCREMENT);
  });

  it("weighs a head from before the fork without the equivocators outside the core", () => {
    const {forkChoice, importBlock, justifiedRoot} = setup();
    const justified = {epoch: 2, root: fromHex(justifiedRoot)};
    const parentRoot = importBlock(forkSlot - 2, justifiedRoot, justified);
    // The proposer of the head slot equivocates, so its head is reorged if weak
    for (const graffiti of [1, 2]) importBlock(forkSlot - 1, parentRoot, justified, {graffiti});
    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [nonCore[0]];
    slashing.attestation2.attestingIndices = [nonCore[0]];
    slashing.attestation2.data.beaconBlockRoot = new Uint8Array(32).fill(1);
    forkChoice.onAttesterSlashing(slashing);
    forkChoice.setIzarForkBalances(justifiedRoot, forkBalances);

    forkChoice.updateTime(forkSlot);
    const head = forkChoice.updateHead();
    expect(head.slot).toBe(forkSlot - 1);
    expect(forkChoice.getProposerHead(head, 0, forkSlot).proposerHead.blockRoot).toBe(parentRoot);
  });
});
