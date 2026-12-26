import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {ChainForkConfig, createChainForkConfig} from "@lodestar/config";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView, computeEpochAtSlot} from "@lodestar/state-transition";
import {RootHex, Slot, ValidatorIndex, phase0, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  CheckpointWithBalance,
  CheckpointWithTotalBalance,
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
import {getBlockRoot} from "../../utils/index.js";
import {genesisSlot, gloasConfig, toProtoBlock} from "./proposerHeadTestUtils.js";

// 10 validators per slot committee:
// - 20% head threshold = 2 validators
// - 160% parent threshold = 16 validators
const VALIDATORS_PER_SLOT = 10;
const TEST_VALIDATOR_COUNT = SLOTS_PER_EPOCH * VALIDATORS_PER_SLOT;
const BALANCE_INC = 32;

const fuluConfig = createChainForkConfig({
  ALTAIR_FORK_EPOCH: 0,
  BELLATRIX_FORK_EPOCH: 0,
  CAPELLA_FORK_EPOCH: 0,
  DENEB_FORK_EPOCH: 0,
  ELECTRA_FORK_EPOCH: 0,
  FULU_FORK_EPOCH: 0,
  GLOAS_FORK_EPOCH: 100,
});

function range(start: number, count: number): ValidatorIndex[] {
  return Array.from({length: count}, (_, i) => start + i);
}

type Impl = "ts" | "native";

describe.each<Impl>(["ts", "native"])("predictProposerHead (%s)", (impl) => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorPayload = new Uint8Array(32).fill(0x22);
  const anchorParentPayload = new Uint8Array(32).fill(0x33);

  function createStore(committeeMembers: ValidatorIndex[] = [], missingState = false): IForkChoiceStore {
    const genesisRootHex = getBlockRoot(genesisSlot);
    const balances = new Uint16Array(TEST_VALIDATOR_COUNT).fill(BALANCE_INC);
    const checkpoint = {epoch: 0, root: genesisRoot, rootHex: genesisRootHex};
    const committee = Uint32Array.from(committeeMembers);
    const mockState = {
      getBeaconCommitteeCountPerSlot: () => 1,
      getBeaconCommittee: () => committee,
      effectiveBalanceIncrements: balances,
    } as unknown as IBeaconStateView;
    const totalBalance = TEST_VALIDATOR_COUNT * BALANCE_INC;
    let justified: CheckpointWithTotalBalance = {checkpoint, balances, totalBalance};

    return {
      currentSlot: genesisSlot,
      get justified(): CheckpointWithTotalBalance {
        return justified;
      },
      set justified(value: CheckpointWithBalance) {
        justified = {...value, totalBalance};
      },
      unrealizedJustified: {checkpoint, balances},
      finalizedBlockDependentRoots: null,
      finalizedCheckpoint: checkpoint,
      unrealizedFinalizedCheckpoint: checkpoint,
      justifiedBalancesGetter: () => balances,
      equivocatingIndices: new Set<ValidatorIndex>(),
      confirmedRoot: genesisRootHex,
      previousEpochObservedJustifiedCheckpoint: checkpoint,
      currentEpochObservedJustifiedCheckpoint: checkpoint,
      previousEpochGreatestUnrealizedCheckpoint: checkpoint,
      previousEpochObservedJustifiedBalances: balances,
      currentEpochObservedJustifiedBalances: balances,
      previousEpochGreatestUnrealizedBalances: balances,
      previousSlotHead: genesisRootHex,
      currentSlotHead: genesisRootHex,
      stateGetter: () => (missingState ? null : mockState),
    };
  }

  function createForkChoice(
    config: ChainForkConfig,
    isGloas: boolean,
    committeeMembers: ValidatorIndex[] = [],
    missingState = false
  ): IForkChoice {
    const store = createStore(committeeMembers, missingState);
    const anchorBlock = toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), isGloas, {
      parentBlockHash: isGloas ? toRootHex(anchorParentPayload) : null,
      executionPayloadBlockHash: isGloas ? toRootHex(anchorParentPayload) : toRootHex(anchorPayload),
      executionStatus: isGloas ? ExecutionStatus.Syncing : ExecutionStatus.Valid,
      payloadStatus: isGloas ? PayloadStatus.PENDING : PayloadStatus.FULL,
    });

    if (impl === "native") {
      return new NativeForkChoice(
        config,
        store,
        {
          block: anchorBlock,
          stateSlot: genesisSlot,
          genesisTime: 0,
          genesisValidatorsRoot: new Uint8Array(32),
          justifiedCheckpoint: genesisCheckpoint,
          finalizedCheckpoint: genesisCheckpoint,
          payloadBlockHash: anchorPayload,
          bidParentBlockHash: isGloas ? anchorParentPayload : null,
        },
        null,
        {proposerBoost: true, proposerBoostReorg: true}
      );
    }

    const protoArray = ProtoArray.initialize(anchorBlock, genesisSlot);
    return new ForkChoice(config, store, protoArray, TEST_VALIDATOR_COUNT, null, {
      proposerBoost: true,
      proposerBoostReorg: true,
    });
  }

  function mockBlockState(
    opts: {
      justified?: phase0.Checkpoint;
      finalized?: phase0.Checkpoint;
      unrealizedJustified?: phase0.Checkpoint;
      unrealizedFinalized?: phase0.Checkpoint;
      targetRoot?: Uint8Array;
    } = {}
  ): IBeaconStateView {
    const justified = opts.justified ?? genesisCheckpoint;
    const finalized = opts.finalized ?? genesisCheckpoint;
    const unrealizedJustified = opts.unrealizedJustified ?? justified;
    const unrealizedFinalized = opts.unrealizedFinalized ?? finalized;
    const targetRoot = opts.targetRoot ?? genesisRoot;
    return {
      currentJustifiedCheckpoint: justified,
      finalizedCheckpoint: finalized,
      computeUnrealizedCheckpoints: () => ({
        justifiedCheckpoint: unrealizedJustified,
        finalizedCheckpoint: unrealizedFinalized,
      }),
      getBlockRootAtSlot: () => targetRoot,
      isExecutionStateType: true,
      isExecutionEnabled: () => true,
      validatorCount: TEST_VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;
  }

  function importBlock(
    forkChoice: IForkChoice,
    isGloas: boolean,
    slot: Slot,
    parentRoot: Uint8Array,
    receiveDelayMs: number,
    opts: {
      proposerIndex?: number;
      salt?: number;
      state?: IBeaconStateView;
    } = {}
  ): ProtoBlock {
    forkChoice.updateTime(slot);
    const salt = opts.salt ?? 0;
    const state = opts.state ?? mockBlockState();
    if (isGloas) {
      const block = ssz.gloas.BeaconBlock.defaultValue();
      block.slot = slot;
      block.proposerIndex = opts.proposerIndex ?? slot;
      block.parentRoot = parentRoot;
      block.stateRoot = new Uint8Array(32).fill((slot * 16 + salt) & 0xff);
      block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
      block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill((slot + 0x40 + salt) & 0xff);
      return forkChoice.onBlock(
        block,
        state,
        receiveDelayMs,
        0,
        slot,
        ExecutionStatus.Syncing,
        DataAvailabilityStatus.Available
      );
    }

    const block = ssz.fulu.BeaconBlock.defaultValue();
    block.slot = slot;
    block.proposerIndex = opts.proposerIndex ?? slot;
    block.parentRoot = parentRoot;
    block.stateRoot = new Uint8Array(32).fill((slot * 16 + salt) & 0xff);
    block.body.executionPayload.blockHash = new Uint8Array(32).fill((slot + 0x40 + salt) & 0xff);
    block.body.executionPayload.parentHash = anchorPayload;
    return forkChoice.onBlock(
      block,
      state,
      receiveDelayMs,
      0,
      slot,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );
  }

  function vote(
    forkChoice: IForkChoice,
    slot: Slot,
    blockRootHex: RootHex,
    attestingIndices: ValidatorIndex[],
    targetRoot: Uint8Array = genesisRoot,
    index = 0
  ): void {
    forkChoice.onAttestation(
      {
        attestingIndices,
        data: {
          slot,
          index,
          beaconBlockRoot: fromHexString(blockRootHex),
          source: {epoch: 0, root: targetRoot},
          target: {epoch: computeEpochAtSlot(slot), root: targetRoot},
        },
        signature: new Uint8Array(96),
      },
      `${slot}-${blockRootHex}-${index}-${attestingIndices[0]}`,
      false
    );
  }

  function predict(forkChoice: IForkChoice, slot: Slot, msFromSlot: number): ProtoBlock {
    return forkChoice.updateAndGetHead({
      mode: UpdateHeadOpt.GetPredictedProposerHead,
      slot,
      msFromSlot,
    }).head;
  }

  function propose(forkChoice: IForkChoice, slot: Slot): ProtoBlock {
    forkChoice.updateTime(slot);
    return forkChoice.updateAndGetHead({
      mode: UpdateHeadOpt.GetProposerHead,
      slot,
      msFromSlot: 0,
    }).head;
  }

  function setupLateGloasChain(committeeMembers: ValidatorIndex[] = [], missingState = false) {
    const lateMs = gloasConfig.SLOT_DURATION_MS - 1;
    const forkChoice = createForkChoice(gloasConfig, true, committeeMembers, missingState);
    const parent = importBlock(forkChoice, true, 1, genesisRoot, 0, {proposerIndex: 1});
    const head = importBlock(forkChoice, true, 2, fromHexString(parent.blockRoot), lateMs, {proposerIndex: 2});
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    return {forkChoice, parent, head, lateMs};
  }

  it("keeps a late head once queued votes reach 20% and stays read-only", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    vote(forkChoice, 1, parent.blockRoot, range(0, 17));
    vote(forkChoice, 2, head.blockRoot, range(20, 2));

    const headBefore = forkChoice.getHead().blockRoot;
    const predicted = predict(forkChoice, 2, lateMs);
    expect(predicted.blockRoot).toBe(head.blockRoot);
    expect(forkChoice.getTime()).toBe(2);
    expect(forkChoice.getHead().blockRoot).toBe(headBefore);
    // Repeated call returns the exact same result without mutating internal state
    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(head.blockRoot);

    // Matches getProposerHead once slot 3 starts
    expect(propose(forkChoice, 3).blockRoot).toBe(head.blockRoot);
  });

  it("predicts reorg for a late weak head when projected parent weight exceeds 160% without flushing updateHead", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    // 10 unapplied past-slot votes (in voteNextIndices, NOT flushed via updateHead) + 7 queued = 17 (> 160%)
    vote(forkChoice, 1, parent.blockRoot, range(0, 10));
    vote(forkChoice, 2, parent.blockRoot, range(10, 7));
    vote(forkChoice, 2, head.blockRoot, range(20, 1));

    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(parent.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(parent.blockRoot);
  });

  it("keeps a late weak head when projected parent weight is <= 160%", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    vote(forkChoice, 1, parent.blockRoot, range(0, 10));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    vote(forkChoice, 2, parent.blockRoot, range(10, 6));

    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(head.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(head.blockRoot);
  });

  it("does not double-count validators who revote for parent in the queued slot", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    // Same 10 validators vote for parent in slot 1 (applied) and slot 2 (queued) -> still 10 (<= 160%)
    vote(forkChoice, 1, parent.blockRoot, range(0, 10));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    vote(forkChoice, 2, parent.blockRoot, range(0, 10));

    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(head.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(head.blockRoot);
  });

  it("subtracts a displaced parent vote when the validator switches outside parent's subtree", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    // 17 applied votes on parent (> 160%), then validator 0 switches to genesis in slot 2 -> 16 (<= 160%)
    vote(forkChoice, 1, parent.blockRoot, range(0, 17));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    vote(forkChoice, 2, getBlockRoot(genesisSlot), range(0, 1));

    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(head.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(head.blockRoot);
  });

  it("counts queued votes on a sibling child of parent toward parent weight only", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    const sibling = importBlock(forkChoice, true, 2, fromHexString(parent.blockRoot), lateMs, {
      proposerIndex: 9,
      salt: 1,
    });
    vote(forkChoice, 1, parent.blockRoot, range(0, 10));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    const canonicalHead = forkChoice.getHead();
    const otherChildRoot = canonicalHead.blockRoot === sibling.blockRoot ? head.blockRoot : sibling.blockRoot;
    expect(otherChildRoot).not.toBe(canonicalHead.blockRoot);

    // 10 applied + 5 queued on parent + 1 queued on canonicalHead + 1 queued on sibling = 17 (> 160%).
    // Without the sibling vote parent would be 16 (<= 160%). Both children tie at 1 (< 20%) so canonicalHead stays head.
    vote(forkChoice, 2, parent.blockRoot, range(10, 5));
    vote(forkChoice, 2, canonicalHead.blockRoot, range(15, 1));
    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(canonicalHead.blockRoot);

    vote(forkChoice, 2, otherChildRoot, range(16, 1));
    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(parent.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(parent.blockRoot);
  });

  it("ignores queued votes with slot >= proposalSlot", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    vote(forkChoice, 1, parent.blockRoot, range(0, 17));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    vote(forkChoice, 3, head.blockRoot, range(20, 5));

    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(parent.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(parent.blockRoot);
  });

  it("handles proposer equivocation using projected head weight without requiring strong parent", () => {
    const forkChoice = createForkChoice(gloasConfig, true);
    const parent = importBlock(forkChoice, true, 1, genesisRoot, 0, {proposerIndex: 1});
    importBlock(forkChoice, true, 2, fromHexString(parent.blockRoot), 0, {proposerIndex: 2, salt: 0});
    importBlock(forkChoice, true, 2, fromHexString(parent.blockRoot), 0, {proposerIndex: 2, salt: 1});
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    const canonicalHead = forkChoice.getHead();
    expect(canonicalHead.slot).toBe(2);

    // Zero parent votes: weak equivocating head still predicts reorg onto parent
    expect(predict(forkChoice, 2, 0).blockRoot).toBe(parent.blockRoot);

    // Once canonicalHead gets >= 20% queued votes, prediction keeps canonicalHead
    vote(forkChoice, 2, canonicalHead.blockRoot, range(0, 2));
    expect(predict(forkChoice, 2, 0).blockRoot).toBe(canonicalHead.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(canonicalHead.blockRoot);
  });

  it("discounts an attester slashed after their vote was applied", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    // 17 applied votes on parent (> 160%), then validator 0 is slashed (not in head committee) -> drops to 16 (<= 160%)
    vote(forkChoice, 1, parent.blockRoot, range(0, 17));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});

    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [0];
    slashing.attestation2.attestingIndices = [0];
    slashing.attestation1.data.beaconBlockRoot = fromHexString(parent.blockRoot);
    slashing.attestation2.data.beaconBlockRoot = genesisRoot;
    forkChoice.onAttesterSlashing(slashing);

    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(head.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(head.blockRoot);
  });

  it("discounts slashed attesters and adds back head-slot committee equivocators", () => {
    const committee = [0, 1];
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain(committee);
    vote(forkChoice, 1, parent.blockRoot, range(10, 17));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    vote(forkChoice, 2, parent.blockRoot, committee);

    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = committee;
    slashing.attestation2.attestingIndices = committee;
    slashing.attestation1.data.beaconBlockRoot = fromHexString(parent.blockRoot);
    slashing.attestation2.data.beaconBlockRoot = fromHexString(head.blockRoot);
    forkChoice.onAttesterSlashing(slashing);

    // Validators 0 & 1 are in head's committee -> added back to head weight (20%) -> keeps head
    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(head.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(head.blockRoot);
  });

  it("falls back to keeping head when an equivocator is known and head state is missing", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain([0], true);
    vote(forkChoice, 1, parent.blockRoot, range(0, 17));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});

    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [0];
    slashing.attestation2.attestingIndices = [0];
    slashing.attestation2.data.beaconBlockRoot = fromHexString(head.blockRoot);
    forkChoice.onAttesterSlashing(slashing);

    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(head.blockRoot);
  });

  it("evaluates proposalSlot === currentSlot before and after the reorg cutoff", () => {
    const {forkChoice, parent, head, lateMs} = setupLateGloasChain();
    vote(forkChoice, 1, parent.blockRoot, range(0, 17));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});

    const cutoffMs = gloasConfig.getProposerReorgCutoffMs(gloasConfig.getForkName(3));
    expect(predict(forkChoice, 3, cutoffMs).blockRoot).toBe(parent.blockRoot);
    expect(predict(forkChoice, 3, cutoffMs + 1).blockRoot).toBe(head.blockRoot);
    expect(lateMs).toBeGreaterThan(cutoffMs);
  });

  it("skips parent_not_strong pre-Gloas while still enforcing head_not_weak and same-epoch non-replacement", () => {
    const lateMs = fuluConfig.SLOT_DURATION_MS - 1;
    const forkChoice = createForkChoice(fuluConfig, false);
    const parent = importBlock(forkChoice, false, 1, genesisRoot, 0, {proposerIndex: 1});
    const head = importBlock(forkChoice, false, 2, fromHexString(parent.blockRoot), lateMs, {proposerIndex: 2});
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});

    // Zero parent votes: pre-Gloas skips parent_not_strong -> predicts reorg for weak late head.
    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(parent.blockRoot);

    // 17 validators vote for parent in slot 1 (epoch 0), then 5 of them vote for head in slot 2 (same epoch 0).
    // In pre-Gloas, same-epoch replacement is ignored -> head stays weak (0) -> still predicts reorg.
    vote(forkChoice, 1, parent.blockRoot, range(0, 17));
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
    vote(forkChoice, 2, head.blockRoot, range(0, 5));
    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(parent.blockRoot);

    // 2 fresh validators (not voted in epoch 0) vote for head in slot 2 -> head >= 20% -> keeps head.
    vote(forkChoice, 2, head.blockRoot, range(20, 2));
    expect(predict(forkChoice, 2, lateMs).blockRoot).toBe(head.blockRoot);
    expect(propose(forkChoice, 3).blockRoot).toBe(head.blockRoot);
  });

  it("accounts for unrealized finalized checkpoint pull-up across an epoch boundary", () => {
    const lateMs = gloasConfig.SLOT_DURATION_MS - 1;
    const forkChoice = createForkChoice(gloasConfig, true);
    const parentSlot = 4 * SLOTS_PER_EPOCH - 2;
    const headSlot = 4 * SLOTS_PER_EPOCH - 1;
    const proposalSlot = 4 * SLOTS_PER_EPOCH;
    const boundaryState = mockBlockState({
      justified: {epoch: 2, root: genesisRoot},
      finalized: {epoch: 1, root: genesisRoot},
      unrealizedJustified: {epoch: 3, root: genesisRoot},
      unrealizedFinalized: {epoch: 2, root: genesisRoot},
    });

    const parent = importBlock(forkChoice, true, parentSlot, genesisRoot, 0, {
      proposerIndex: 1,
      state: boundaryState,
    });
    importBlock(forkChoice, true, headSlot, fromHexString(parent.blockRoot), lateMs, {
      proposerIndex: 2,
      state: boundaryState,
    });
    forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});

    vote(forkChoice, parentSlot, parent.blockRoot, range(0, 17));

    expect(predict(forkChoice, headSlot, lateMs).blockRoot).toBe(parent.blockRoot);
    expect(propose(forkChoice, proposalSlot).blockRoot).toBe(parent.blockRoot);
  });
});

describe("predictProposerHead TS vs Native randomized parity", () => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorPayload = new Uint8Array(32).fill(0x22);
  const anchorParentPayload = new Uint8Array(32).fill(0x33);

  function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function buildPair(committeeMembers: ValidatorIndex[]) {
    const genesisRootHex = getBlockRoot(genesisSlot);
    const checkpoint = {epoch: 0, root: genesisRoot, rootHex: genesisRootHex};
    const makeFcStore = (): IForkChoiceStore => {
      const balances = new Uint16Array(TEST_VALIDATOR_COUNT).fill(BALANCE_INC);
      const committee = Uint32Array.from(committeeMembers);
      const mockState = {
        getBeaconCommitteeCountPerSlot: () => 1,
        getBeaconCommittee: () => committee,
        effectiveBalanceIncrements: balances,
      } as unknown as IBeaconStateView;
      return {
        currentSlot: genesisSlot,
        justified: {checkpoint, balances, totalBalance: TEST_VALIDATOR_COUNT * BALANCE_INC},
        unrealizedJustified: {checkpoint, balances},
        finalizedBlockDependentRoots: null,
        finalizedCheckpoint: checkpoint,
        unrealizedFinalizedCheckpoint: checkpoint,
        justifiedBalancesGetter: () => balances,
        equivocatingIndices: new Set<ValidatorIndex>(),
        confirmedRoot: genesisRootHex,
        previousEpochObservedJustifiedCheckpoint: checkpoint,
        currentEpochObservedJustifiedCheckpoint: checkpoint,
        previousEpochGreatestUnrealizedCheckpoint: checkpoint,
        previousEpochObservedJustifiedBalances: balances,
        currentEpochObservedJustifiedBalances: balances,
        previousEpochGreatestUnrealizedBalances: balances,
        previousSlotHead: genesisRootHex,
        currentSlotHead: genesisRootHex,
        stateGetter: () => mockState,
      };
    };

    const anchorBlock = toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
      parentBlockHash: toRootHex(anchorParentPayload),
      executionPayloadBlockHash: toRootHex(anchorParentPayload),
      executionStatus: ExecutionStatus.Syncing,
      payloadStatus: PayloadStatus.PENDING,
    });
    const tsFc = new ForkChoice(
      gloasConfig,
      makeFcStore(),
      ProtoArray.initialize(anchorBlock, genesisSlot),
      TEST_VALIDATOR_COUNT,
      null,
      {proposerBoost: true, proposerBoostReorg: true}
    );
    const nativeFc = new NativeForkChoice(
      gloasConfig,
      makeFcStore(),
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
      null,
      {proposerBoost: true, proposerBoostReorg: true}
    );
    return [tsFc, nativeFc] as const;
  }

  it("matches between TS, Native, and post-tick getProposerHead across 25 seeded scenarios", () => {
    const lateMs = gloasConfig.SLOT_DURATION_MS - 1;
    const blockState = {
      currentJustifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
      computeUnrealizedCheckpoints: () => ({
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
      }),
      getBlockRootAtSlot: () => genesisRoot,
      isExecutionStateType: true,
      isExecutionEnabled: () => true,
      validatorCount: TEST_VALIDATOR_COUNT,
    } as unknown as IBeaconStateView;

    for (let seed = 1; seed <= 25; seed++) {
      const rand = mulberry32(seed * 97 + 13);
      const committee = [0, 1, 2];
      const [tsFc, nativeFc] = buildPair(committee);
      const fcs: IForkChoice[] = [tsFc, nativeFc];

      const makeBlock = (slot: Slot, parentRoot: Uint8Array, proposerIndex: number, salt: number) => {
        const block = ssz.gloas.BeaconBlock.defaultValue();
        block.slot = slot;
        block.proposerIndex = proposerIndex;
        block.parentRoot = parentRoot;
        block.stateRoot = new Uint8Array(32).fill((slot * 16 + salt + seed) & 0xff);
        block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
        block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(
          (slot + 0x40 + salt + seed) & 0xff
        );
        return block;
      };

      const parentBlock = makeBlock(1, genesisRoot, 1, 0);
      const parentRoot = ssz.gloas.BeaconBlock.hashTreeRoot(parentBlock);
      const headDelayMs = rand() < 0.85 ? lateMs : 0;
      const headBlock = makeBlock(2, parentRoot, 2, 0);
      const headRoot = ssz.gloas.BeaconBlock.hashTreeRoot(headBlock);
      const hasSibling = rand() < 0.4;
      const isProposerEquiv = hasSibling && rand() < 0.5;
      const siblingBlock = makeBlock(2, parentRoot, isProposerEquiv ? 2 : 9, 1);
      const siblingRoot = ssz.gloas.BeaconBlock.hashTreeRoot(siblingBlock);

      for (const fc of fcs) {
        fc.updateTime(1);
        fc.onBlock(parentBlock, blockState, 0, 0, 1, ExecutionStatus.Syncing, DataAvailabilityStatus.Available);
        fc.updateTime(2);
        fc.onBlock(headBlock, blockState, headDelayMs, 0, 2, ExecutionStatus.Syncing, DataAvailabilityStatus.Available);
        if (hasSibling) {
          fc.onBlock(
            siblingBlock,
            blockState,
            headDelayMs,
            0,
            2,
            ExecutionStatus.Syncing,
            DataAvailabilityStatus.Available
          );
        }
        fc.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
      }

      // Random slot 1 votes (applied or pending) across anchor and parent
      const flushAfterSlot1 = rand() < 0.5;
      const slot1Count = Math.floor(rand() * 24);
      const slot1Parent: ValidatorIndex[] = [];
      const slot1Anchor: ValidatorIndex[] = [];
      for (let v = 0; v < slot1Count; v++) {
        (rand() < 0.85 ? slot1Parent : slot1Anchor).push(v);
      }
      for (const fc of fcs) {
        if (slot1Parent.length > 0) {
          fc.onAttestation(
            {
              attestingIndices: slot1Parent,
              data: {
                slot: 1,
                index: 0,
                beaconBlockRoot: parentRoot,
                source: genesisCheckpoint,
                target: genesisCheckpoint,
              },
              signature: new Uint8Array(96),
            },
            `s1-p-${seed}`,
            false
          );
        }
        if (slot1Anchor.length > 0) {
          fc.onAttestation(
            {
              attestingIndices: slot1Anchor,
              data: {
                slot: 1,
                index: 0,
                beaconBlockRoot: genesisRoot,
                source: genesisCheckpoint,
                target: genesisCheckpoint,
              },
              signature: new Uint8Array(96),
            },
            `s1-a-${seed}`,
            false
          );
        }
        if (flushAfterSlot1) {
          fc.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
        }
      }

      // Random slot 2 queued votes across anchor, parent, head, sibling
      const targets = [genesisRoot, parentRoot, headRoot, ...(hasSibling ? [siblingRoot] : [])];
      const byTarget = targets.map(() => [] as ValidatorIndex[]);
      const slot2Start = Math.floor(rand() * 12);
      const slot2Count = Math.floor(rand() * 14);
      for (let v = slot2Start; v < slot2Start + slot2Count && v < TEST_VALIDATOR_COUNT; v++) {
        const pick = Math.floor(rand() * targets.length);
        byTarget[pick].push(v);
      }
      for (const fc of fcs) {
        for (let t = 0; t < targets.length; t++) {
          if (byTarget[t].length === 0) continue;
          fc.onAttestation(
            {
              attestingIndices: byTarget[t],
              data: {
                slot: 2,
                index: 0,
                beaconBlockRoot: targets[t],
                source: genesisCheckpoint,
                target: genesisCheckpoint,
              },
              signature: new Uint8Array(96),
            },
            `s2-${t}-${seed}`,
            false
          );
        }
      }

      // Occasional attester slashing (on applied or queued voters)
      if (rand() < 0.3) {
        const slashed = [Math.floor(rand() * 4)];
        const slashing = ssz.phase0.AttesterSlashing.defaultValue();
        slashing.attestation1.attestingIndices = slashed;
        slashing.attestation2.attestingIndices = slashed;
        slashing.attestation1.data.beaconBlockRoot = parentRoot;
        slashing.attestation2.data.beaconBlockRoot = headRoot;
        for (const fc of fcs) fc.onAttesterSlashing(slashing);
      }

      const canonicalBefore = tsFc.getHead().blockRoot;
      expect(nativeFc.getHead().blockRoot, `seed ${seed} canonical head mismatch`).toBe(canonicalBefore);

      const tsPredicted = tsFc.updateAndGetHead({
        mode: UpdateHeadOpt.GetPredictedProposerHead,
        slot: 2,
        msFromSlot: lateMs,
      }).head.blockRoot;
      const nativePredicted = nativeFc.updateAndGetHead({
        mode: UpdateHeadOpt.GetPredictedProposerHead,
        slot: 2,
        msFromSlot: lateMs,
      }).head.blockRoot;
      expect(tsPredicted, `seed ${seed} TS vs Native prediction mismatch`).toBe(nativePredicted);

      // Tick to slot 3 and check exact match with getProposerHead when canonical head didn't flip
      tsFc.updateTime(3);
      nativeFc.updateTime(3);
      const tsProposed = tsFc.updateAndGetHead({mode: UpdateHeadOpt.GetProposerHead, slot: 3, msFromSlot: 0}).head
        .blockRoot;
      const nativeProposed = nativeFc.updateAndGetHead({mode: UpdateHeadOpt.GetProposerHead, slot: 3, msFromSlot: 0})
        .head.blockRoot;
      expect(tsProposed, `seed ${seed} TS vs Native getProposerHead mismatch`).toBe(nativeProposed);
      if (tsFc.getHead().blockRoot === canonicalBefore) {
        expect(tsPredicted, `seed ${seed} prediction vs getProposerHead mismatch`).toBe(tsProposed);
      }
    }
  });
});
