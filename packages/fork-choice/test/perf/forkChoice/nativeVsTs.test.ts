import {bench, describe} from "@chainsafe/benchmark";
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

/**
 * `ForkChoice` and `NativeForkChoice` on the same mainnet-shaped workload, driven only through
 * `IForkChoice`: every validator votes once per epoch, one slot's committee split into 64
 * aggregates, on a pre-Gloas chain with a block in every slot.
 */
const VALIDATOR_COUNT = 1_000_000;
const AGGREGATES_PER_SLOT = 64;
const INITIAL_SLOTS = 80;

const genesisRoot: RootHex = `0x${"01".repeat(32)}`;
const genesisCheckpoint: phase0.Checkpoint = {epoch: 0, root: fromHex(genesisRoot)};
const signature = new Uint8Array(96);

/** The aggregates of each slot of an epoch: validator `v` attests at slot `v % SLOTS_PER_EPOCH` */
const aggregatesBySlot: number[][][] = Array.from({length: SLOTS_PER_EPOCH}, (_, slotInEpoch) => {
  const members: number[] = [];
  for (let v = slotInEpoch; v < VALIDATOR_COUNT; v += SLOTS_PER_EPOCH) members.push(v);
  const size = Math.ceil(members.length / AGGREGATES_PER_SLOT);
  return Array.from({length: AGGREGATES_PER_SLOT}, (_, i) => members.slice(i * size, (i + 1) * size));
});

type Chain = {forkChoice: IForkChoice; roots: RootHex[]; state: IBeaconStateView; slot: Slot};

function newStore(): IForkChoiceStore {
  const balances = new Uint16Array(VALIDATOR_COUNT).fill(32);
  const checkpoint = {...genesisCheckpoint, rootHex: genesisRoot};
  return {
    currentSlot: 0,
    justified: {checkpoint, balances, totalBalance: computeTotalBalance(balances)},
    unrealizedJustified: {checkpoint, balances},
    finalizedBlockDependentRoots: null,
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
    shufflingGetter: () => null,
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

function newChain(native: boolean): Chain {
  const opts = {proposerBoost: true, proposerBoostReorg: true};
  const forkChoice = native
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
  const roots = [genesisRoot];
  const state = {
    forkName: "phase0",
    currentJustifiedCheckpoint: genesisCheckpoint,
    finalizedCheckpoint: genesisCheckpoint,
    computeUnrealizedCheckpoints: () => ({
      justifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
    }),
    getBlockRootAtSlot: (slot: Slot) => fromHex(roots[slot]),
    validatorCount: VALIDATOR_COUNT,
  } as unknown as IBeaconStateView;
  const chain = {forkChoice, roots, state, slot: 0};
  for (let slot = 1; slot <= INITIAL_SLOTS; slot++) {
    importBlock(chain, slot);
    vote(chain, slot);
  }
  chain.forkChoice.updateTime(INITIAL_SLOTS + 1);
  updateHead(chain);
  return chain;
}

function importBlock(chain: Chain, slot: Slot): void {
  chain.forkChoice.updateTime(slot);
  const block = ssz.phase0.BeaconBlock.defaultValue();
  block.slot = slot;
  block.proposerIndex = slot % VALIDATOR_COUNT;
  block.parentRoot = fromHex(chain.roots[slot - 1]);
  const {blockRoot} = chain.forkChoice.onBlock(
    block,
    chain.state,
    0,
    0,
    slot,
    ExecutionStatus.PreMerge,
    DataAvailabilityStatus.PreData
  );
  chain.roots[slot] = blockRoot;
  chain.slot = slot;
}

/** The committee of `slot` votes for the block of `slot`, as gossip delivers it during the slot */
function vote(chain: Chain, slot: Slot): void {
  const epochStart = slot - (slot % SLOTS_PER_EPOCH);
  const data: phase0.AttestationData = {
    slot,
    index: 0,
    beaconBlockRoot: fromHex(chain.roots[slot]),
    source: genesisCheckpoint,
    target: {epoch: epochStart / SLOTS_PER_EPOCH, root: fromHex(chain.roots[epochStart])},
  };
  for (const attestingIndices of aggregatesBySlot[slot % SLOTS_PER_EPOCH]) {
    chain.forkChoice.onAttestation({attestingIndices, data, signature}, `${slot}`);
  }
}

function updateHead(chain: Chain): void {
  chain.forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
}

describe(`fork choice ts vs native, ${VALIDATOR_COUNT} validators`, () => {
  for (const native of [false, true]) {
    const name = native ? "native" : "ts";

    bench<Chain, Chain>({
      id: `${name} slot: ${VALIDATOR_COUNT / SLOTS_PER_EPOCH} votes, tick, updateHead`,
      before: () => newChain(native),
      beforeEach: (chain) => {
        importBlock(chain, chain.slot + 1);
        return chain;
      },
      fn: (chain) => {
        vote(chain, chain.slot);
        chain.forkChoice.updateTime(chain.slot + 1);
        updateHead(chain);
      },
    });

    bench<Chain, Chain>({
      id: `${name} block: onBlock, updateHead`,
      before: () => newChain(native),
      beforeEach: (chain) => chain,
      fn: (chain) => {
        importBlock(chain, chain.slot + 1);
        updateHead(chain);
      },
    });
  }
});
