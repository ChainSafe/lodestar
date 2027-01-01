import {describe, expect, it} from "vitest";
import {config} from "@lodestar/config/default";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {RootHex, Slot, phase0, ssz} from "@lodestar/types";
import {fromHex} from "@lodestar/utils";
import {computeTotalBalance} from "../../../src/forkChoice/store.js";
import {
  ExecutionStatus,
  ForkChoice,
  IForkChoice,
  IForkChoiceStore,
  NativeForkChoice,
  PayloadStatus,
  ProtoArray,
  ProtoBlock,
  UpdateHeadOpt,
} from "../../../src/index.js";

const VALIDATOR_COUNT = 64;
const genesisRoot: RootHex = `0x${"01".repeat(32)}`;
const genesisCheckpoint: phase0.Checkpoint = {epoch: 0, root: fromHex(genesisRoot)};
const lateDelayMs = 12_000;

function newStore(): IForkChoiceStore {
  const balances = new Uint16Array(VALIDATOR_COUNT).fill(32);
  const checkpoint = {...genesisCheckpoint, rootHex: genesisRoot};
  return {
    currentSlot: 0,
    justified: {checkpoint, balances, totalBalance: computeTotalBalance(balances)},
    unrealizedJustified: {checkpoint, balances},
    finalizedCheckpoint: checkpoint,
    unrealizedFinalizedCheckpoint: checkpoint,
    justifiedBalancesGetter: () => balances,
    equivocatingIndices: new Set(),
    confirmedRoot: genesisRoot,
    previousEpochObservedJustifiedCheckpoint: checkpoint,
    currentEpochObservedJustifiedCheckpoint: checkpoint,
    previousEpochGreatestUnrealizedCheckpoint: checkpoint,
    previousEpochObservedJustifiedBalances: balances,
    currentEpochObservedJustifiedBalances: balances,
    previousEpochGreatestUnrealizedBalances: balances,
    previousSlotHead: genesisRoot,
    currentSlotHead: genesisRoot,
    stateGetter: () => null,
  };
}

function genesisBlock(): ProtoBlock {
  return {
    slot: 0,
    blockRoot: genesisRoot,
    parentRoot: `0x${"00".repeat(32)}`,
    stateRoot: genesisRoot,
    targetRoot: genesisRoot,
    justifiedEpoch: 0,
    justifiedRoot: genesisRoot,
    finalizedEpoch: 0,
    finalizedRoot: genesisRoot,
    unrealizedJustifiedEpoch: 0,
    unrealizedJustifiedRoot: genesisRoot,
    unrealizedFinalizedEpoch: 0,
    unrealizedFinalizedRoot: genesisRoot,
    timeliness: true,
    ptcTimeliness: true,
    importedTimely: true,
    proposerIndex: 0,
    executionPayloadBlockHash: null,
    executionStatus: ExecutionStatus.PreMerge,
    dataAvailabilityStatus: DataAvailabilityStatus.PreData,
    parentBlockHash: null,
    payloadStatus: PayloadStatus.FULL,
  };
}

function newForkChoice(native: boolean): IForkChoice {
  const opts = {proposerBoost: true, proposerBoostReorg: true};
  return native
    ? new NativeForkChoice(
        config,
        newStore(),
        {
          block: genesisBlock(),
          stateSlot: 0,
          genesisTime: 0,
          genesisValidatorsRoot: new Uint8Array(32),
          justifiedCheckpoint: genesisCheckpoint,
          finalizedCheckpoint: genesisCheckpoint,
          payloadBlockHash: null,
          bidParentBlockHash: null,
        },
        null,
        opts
      )
    : new ForkChoice(config, newStore(), ProtoArray.initialize(genesisBlock(), 0), VALIDATOR_COUNT, null, opts);
}

function importBlock(forkChoice: IForkChoice, slot: Slot, parent: ProtoBlock, receiveDelayMs: number): ProtoBlock {
  forkChoice.updateTime(slot);
  const block = ssz.phase0.BeaconBlock.defaultValue();
  block.slot = slot;
  block.proposerIndex = slot;
  block.parentRoot = fromHex(parent.blockRoot);
  const state = {
    forkName: "phase0",
    currentJustifiedCheckpoint: genesisCheckpoint,
    finalizedCheckpoint: genesisCheckpoint,
    computeUnrealizedCheckpoints: () => ({
      justifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
    }),
    // The parent is the only block between genesis and `slot` on its branch
    getBlockRootAtSlot: (atSlot: Slot) => fromHex(atSlot >= parent.slot ? parent.blockRoot : genesisRoot),
    validatorCount: VALIDATOR_COUNT,
  } as unknown as IBeaconStateView;
  return forkChoice.onBlock(
    block,
    state,
    receiveDelayMs,
    0,
    slot,
    ExecutionStatus.PreMerge,
    DataAvailabilityStatus.PreData
  );
}

function vote(forkChoice: IForkChoice, validatorIndices: number[], block: ProtoBlock, slot: Slot): void {
  const data: phase0.AttestationData = {
    slot,
    index: 0,
    beaconBlockRoot: fromHex(block.blockRoot),
    source: genesisCheckpoint,
    // The voted blocks are from epoch 0, so they are their own target in later epochs
    target: {epoch: Math.floor(slot / SLOTS_PER_EPOCH), root: fromHex(block.blockRoot)},
  };
  forkChoice.onAttestation(
    {attestingIndices: validatorIndices, data, signature: new Uint8Array(96)},
    `${slot}-${block.blockRoot}`
  );
}

function updateHead(forkChoice: IForkChoice): ProtoBlock {
  return forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead}).head;
}

/**
 * Two branches whose proposer shuffling dependent root for epoch 2 differs: `a` is the block at the
 * dependent slot, `b` skips that slot
 */
function twoShufflingBranches(native: boolean): {forkChoice: IForkChoice; a: ProtoBlock; b: ProtoBlock} {
  const forkChoice = newForkChoice(native);
  const genesis = forkChoice.getHead();
  const b = importBlock(forkChoice, SLOTS_PER_EPOCH - 2, genesis, lateDelayMs);
  const a = importBlock(forkChoice, SLOTS_PER_EPOCH - 1, genesis, lateDelayMs);
  return {forkChoice, a, b};
}

describe("fork choice head follows votes", () => {
  const epoch2Slot = 2 * SLOTS_PER_EPOCH;

  for (const native of [false, true]) {
    describe(native ? "native" : "ts", () => {
      it("withholds the boost from a block on the branch that lost the head to a vote since the last head update", () => {
        const {forkChoice, a, b} = twoShufflingBranches(native);
        forkChoice.updateTime(epoch2Slot + 1);
        vote(forkChoice, [0, 1], a, epoch2Slot);
        updateHead(forkChoice);
        expect(forkChoice.getHeadRoot()).toBe(a.blockRoot);
        vote(forkChoice, [2, 3, 4], b, epoch2Slot);

        const block = importBlock(forkChoice, epoch2Slot + 1, a, 0);

        expect(forkChoice.getProposerBoostRoot()).not.toBe(block.blockRoot);
        expect(updateHead(forkChoice).blockRoot).toBe(b.blockRoot);
      });

      it("boosts a block on the branch that won the head with a vote since the last head update", () => {
        const {forkChoice, a, b} = twoShufflingBranches(native);
        forkChoice.updateTime(epoch2Slot + 1);
        vote(forkChoice, [0, 1], a, epoch2Slot);
        updateHead(forkChoice);
        vote(forkChoice, [2, 3, 4], b, epoch2Slot);

        const block = importBlock(forkChoice, epoch2Slot + 1, b, 0);

        expect(forkChoice.getProposerBoostRoot()).toBe(block.blockRoot);
        expect(updateHead(forkChoice).blockRoot).toBe(block.blockRoot);
      });

      it("moves the head at the slot tick to the branch the previous slot voted for", () => {
        const {forkChoice, a, b} = twoShufflingBranches(native);
        forkChoice.updateTime(epoch2Slot);
        vote(forkChoice, [0, 1], a, epoch2Slot - 1);
        updateHead(forkChoice);
        expect(forkChoice.getHeadRoot()).toBe(a.blockRoot);
        // Queued until the slot ends
        vote(forkChoice, [2, 3, 4], b, epoch2Slot);

        forkChoice.updateTime(epoch2Slot + 1);

        expect(forkChoice.getHeadRoot()).toBe(b.blockRoot);
      });

      it("drops the votes of new equivocators at the next head update", () => {
        const {forkChoice, a, b} = twoShufflingBranches(native);
        forkChoice.updateTime(epoch2Slot + 1);
        vote(forkChoice, [0, 1, 2], a, epoch2Slot);
        vote(forkChoice, [3, 4], b, epoch2Slot);
        expect(updateHead(forkChoice).blockRoot).toBe(a.blockRoot);

        const slashing = ssz.phase0.AttesterSlashing.defaultValue();
        slashing.attestation1.attestingIndices = [0, 1];
        slashing.attestation2.attestingIndices = [0, 1];
        slashing.attestation2.data.beaconBlockRoot = fromHex(a.blockRoot);
        forkChoice.onAttesterSlashing(slashing);

        expect(updateHead(forkChoice).blockRoot).toBe(b.blockRoot);
      });
    });
  }
});
