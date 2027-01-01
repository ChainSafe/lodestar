import {describe, expect, it, vi} from "vitest";
import {EFFECTIVE_BALANCE_INCREMENT, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, computeEpochAtSlot} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {
  buildFastConfirmationSnapshot,
  createFastConfirmationCache,
} from "../../../src/forkChoice/fastConfirmation/data.js";
import {FastConfirmationRule} from "../../../src/forkChoice/fastConfirmation/fastConfirmationRule.js";
import {runFastConfirmationRules} from "../../../src/forkChoice/fastConfirmation/rules.js";
import {FastConfirmationDecisionReason} from "../../../src/forkChoice/fastConfirmation/types.js";
import {
  computeAdversarialWeight,
  computeCommitteeWeightBetweenSlots,
  computeEmptySlotSupportDiscount,
  computeProposerScore,
  computeSafetyThreshold,
  findLatestConfirmedDescendant,
  getAttestationScore,
  getCurrentBalanceSource,
  getCurrentTargetScore,
  getEquivocationScore,
  getNodeSupportBetweenSlots,
  getTotalActiveBalance,
  isConfirmedChainSafe,
  isOneConfirmed,
  willCurrentTargetBeJustified,
} from "../../../src/forkChoice/fastConfirmation/utils.js";
import {ExecutionStatus, PayloadStatus} from "../../../src/index.js";
import {
  ZERO_ROOT,
  latestMessagesFor,
  makeBlock,
  makeContext,
  makeSnapshot,
  makeState,
  makeStore,
  rootFromNumber,
} from "./fastConfirmationTestUtils.js";

function gwei(increments: number): bigint {
  return BigInt(increments) * BigInt(EFFECTIVE_BALANCE_INCREMENT);
}

// Spreads validators over the slots of every epoch like mainnet committees, instead of the full set per slot
function withSlotCommittees(state: IBeaconStateView): IBeaconStateView {
  const committees = Array.from({length: SLOTS_PER_EPOCH}, (_, slotIndex) =>
    Uint32Array.from({length: state.validatorCount}, (_, i) => i).filter((i) => i % SLOTS_PER_EPOCH === slotIndex)
  );
  const wrapped = {
    ...state,
    getBeaconCommittee: (slot: Slot) => committees[slot % SLOTS_PER_EPOCH],
    processSlots: (slot: Slot) => ({...wrapped, slot, epoch: computeEpochAtSlot(slot)}),
  } as IBeaconStateView;
  return wrapped;
}

describe("fast confirmation", () => {
  it("computeSafetyThreshold subtracts the empty slot discount from the exact maximum support", () => {
    const parent = makeBlock(1, ZERO_ROOT);
    const block = makeBlock(3, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, block];
    const state = makeState(32, 1, [2 as Slot, 3 as Slot]);
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, block.blockRoot, state);
    const ctx = makeContext(
      4 as Slot,
      block.blockRoot,
      blocks,
      latestMessagesFor(32, parent.blockRoot, 0),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );

    const {threshold, proposerScore, maximumSupport, supportDiscount, adversarialWeight} = computeSafetyThreshold(
      ctx,
      store,
      createFastConfirmationCache(),
      {state, balances: state.effectiveBalanceIncrements},
      block.blockRoot
    );

    // Slots 2 and 3 share the same 32 validators, so they are counted once
    expect(maximumSupport).toBe(gwei(32));
    expect(adversarialWeight).toBe(gwei(8));
    expect(supportDiscount).toBe(gwei(24));
    expect(threshold).toBe((maximumSupport + proposerScore + 2n * adversarialWeight - supportDiscount) / 2n);
  });

  describe("computeCommitteeWeightBetweenSlots", () => {
    const validatorCount = 4 * SLOTS_PER_EPOCH;
    const inactiveIndex = 5;
    const balancePerValidator = 2;

    // Each epoch partitions validators across its slots, with a different assignment per epoch so
    // ranges crossing an epoch boundary see validators in both epochs' committees.
    function committeeAt(slot: Slot): Uint32Array {
      const epoch = Math.floor(slot / SLOTS_PER_EPOCH);
      const indices: ValidatorIndex[] = [];
      for (let i = 0; i < validatorCount; i++) {
        if ((i + epoch * (i >> 1)) % SLOTS_PER_EPOCH === slot % SLOTS_PER_EPOCH) indices.push(i);
      }
      return Uint32Array.from(indices);
    }

    function expectedWeight(startSlot: Slot, endSlot: Slot): number {
      const participants = new Set<ValidatorIndex>();
      for (let slot = startSlot; slot <= endSlot; slot++) {
        for (const i of committeeAt(slot)) participants.add(i);
      }
      participants.delete(inactiveIndex);
      return participants.size * balancePerValidator;
    }

    function setup() {
      const head = makeBlock(2 * SLOTS_PER_EPOCH, ZERO_ROOT);
      const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), head];
      const baseState = makeState(validatorCount, balancePerValidator, [], [], [inactiveIndex]);
      const state = {...baseState, getBeaconCommittee: committeeAt} as typeof baseState;
      const store = makeStore(head.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, head.blockRoot, head.blockRoot, state);
      const ctx = makeContext(
        (2 * SLOTS_PER_EPOCH + 1) as Slot,
        head.blockRoot,
        blocks,
        new Map(),
        {epoch: 0, rootHex: ZERO_ROOT},
        state
      );
      return {ctx, store, balanceSource: {state, balances: state.effectiveBalanceIncrements}};
    }

    it("counts each participant once across an epoch boundary and skips inactive validators", () => {
      const {ctx, store, balanceSource} = setup();
      const cache = createFastConfirmationCache();
      const endSlot = (SLOTS_PER_EPOCH + 2) as Slot;

      // Shorter ranges after longer ones and vice versa, all sharing one end slot sweep
      const startSlots = [SLOTS_PER_EPOCH + 2, 4, SLOTS_PER_EPOCH - 1, 3, SLOTS_PER_EPOCH, 6] as Slot[];
      for (const startSlot of startSlots) {
        expect(
          computeCommitteeWeightBetweenSlots(ctx, store, cache, balanceSource, startSlot, endSlot),
          `wrong weight for slots ${startSlot}..${endSlot}`
        ).toBe(gwei(expectedWeight(startSlot, endSlot)));
      }
      let committeeSizes = 0;
      for (let slot = 3; slot <= endSlot; slot++) committeeSizes += committeeAt(slot).length;
      expect(expectedWeight(3 as Slot, endSlot)).toBeLessThan((committeeSizes - 1) * balancePerValidator);

      // A range within one epoch with a different end slot
      expect(computeCommitteeWeightBetweenSlots(ctx, store, cache, balanceSource, 1 as Slot, 2 as Slot)).toBe(
        gwei(expectedWeight(1 as Slot, 2 as Slot))
      );
    });

    it("matches direct ranges and shared sweeps across balance sources and query ordering", () => {
      const {ctx, store, balanceSource} = setup();
      const cache = createFastConfirmationCache();
      const endSlot = (SLOTS_PER_EPOCH + 2) as Slot;
      const sweepContext = {...ctx, getCurrentSlot: () => (endSlot + 1) as Slot};
      const sweepCache = createFastConfirmationCache();
      const balances = Uint16Array.from({length: validatorCount}, (_, i) => i % 17);
      const sources = [balanceSource, {state: null, balances}];
      for (const source of sources) {
        for (const startSlot of [endSlot, 4, SLOTS_PER_EPOCH - 1, 3, SLOTS_PER_EPOCH, 6]) {
          const participants = new Set<number>();
          for (let slot = startSlot; slot <= endSlot; slot++) {
            for (const index of committeeAt(slot as Slot)) participants.add(index);
          }
          const expected = [...participants].reduce(
            (sum, index) => sum + (source.state && index === inactiveIndex ? 0 : source.balances[index]),
            0
          );
          for (const [context, rangeCache] of [
            [ctx, cache],
            [sweepContext, sweepCache],
          ] as const) {
            expect(
              computeCommitteeWeightBetweenSlots(context, store, rangeCache, source, startSlot as Slot, endSlot),
              `wrong weight for ${startSlot}..${endSlot}`
            ).toBe(gwei(expected));
          }
        }
      }
      expect(cache.committeeSweepByEndSlot.size).toBe(0);
      expect(cache.participantsByRange.size).toBe(6);
      expect(sweepCache.committeeSweepByEndSlot.size).toBe(1);
      expect(sweepCache.participantsByRange.size).toBe(0);
    });

    it("returns the total active balance for a range covering a full epoch", () => {
      const {ctx, store, balanceSource} = setup();
      const cache = createFastConfirmationCache();

      expect(
        computeCommitteeWeightBetweenSlots(
          ctx,
          store,
          cache,
          balanceSource,
          1 as Slot,
          (2 * SLOTS_PER_EPOCH - 1) as Slot
        )
      ).toBe(gwei((validatorCount - 1) * balancePerValidator));
      expect(computeCommitteeWeightBetweenSlots(ctx, store, cache, balanceSource, 3 as Slot, 2 as Slot)).toBe(0n);
    });
  });

  // Perf regression guard: the active balances scan (and in production allocate) the full validator
  // set. They are invariant per balance source within an FCR run but are read several times per
  // is_one_confirmed evaluation, across every block of the epoch-boundary chain walk.
  // The cache must memoize them so the full-set work happens once per run, not once per evaluation.
  it("memoizes active balances once per balance source across a chain walk", () => {
    const blockCount = 32;
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT})];
    for (let slot = 1; slot <= blockCount; slot++) {
      blocks.push(makeBlock(slot, blocks[slot - 1].blockRoot));
    }

    const baseState = makeState(256, 32, [1 as Slot]);
    let activeSetScans = 0;
    const state = {
      ...baseState,
      getCurrentShuffling: () => {
        activeSetScans++;
        return baseState.getCurrentShuffling();
      },
    } as typeof baseState;
    const balanceSource = {state, balances: state.effectiveBalanceIncrements};

    const head = blocks[blockCount];
    const currentSlot = (blockCount + 1) as Slot;
    const store = makeStore(head.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, head.blockRoot, head.blockRoot, state);
    const ctx = makeContext(
      currentSlot,
      head.blockRoot,
      blocks,
      latestMessagesFor(256, head.blockRoot, 0),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );

    // Evaluate every block on the chain with the same per-run cache, mirroring the per-block
    // is_one_confirmed calls of the chain-safety walk / descendant search at an epoch boundary.
    const cache = createFastConfirmationCache();
    for (let slot = 1; slot <= blockCount; slot++) {
      computeSafetyThreshold(ctx, store, cache, balanceSource, blocks[slot].blockRoot);
    }

    // Memoized: one active-set scan per balance source per run, regardless of block count.
    // Without the fix this is ~3 per evaluation (≈ 3 * blockCount).
    expect(activeSetScans).toBe(1);
  });

  it("memoizes total active balance across current-target justification checks", () => {
    const block = makeBlock(1, ZERO_ROOT);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), block];

    const state = makeState(256, 32, [1 as Slot]);
    const store = makeStore(block.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, ZERO_ROOT, block.blockRoot, state);
    const ctx = makeContext(
      2 as Slot,
      block.blockRoot,
      blocks,
      latestMessagesFor(256, block.blockRoot, 0),
      {epoch: 0, rootHex: block.blockRoot},
      state
    );
    const cache = createFastConfirmationCache();
    const totalActiveBalanceComputations = vi.spyOn(cache.activeBalancesByKey, "set");

    expect(willCurrentTargetBeJustified(ctx, store, cache)).toBe(true);
    expect(willCurrentTargetBeJustified(ctx, store, cache)).toBe(true);

    expect(totalActiveBalanceComputations).toHaveBeenCalledTimes(1);
  });

  it("isOneConfirmed returns true only when support exceeds the computed threshold", () => {
    const block = makeBlock(1, ZERO_ROOT);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), block];
    const baseState = makeState(100, 32, [1 as Slot]);
    // Validators 1, 33, 65 and 97 form the slot 1 committee
    const state = {
      ...baseState,
      getBeaconCommittee: (slot: Slot) =>
        Uint32Array.from([0, 1, 2, 3].map((i) => i * 32 + slot)).filter((i) => i < 100),
    } as typeof baseState;
    const store = makeStore(ZERO_ROOT, ZERO_ROOT, ZERO_ROOT, 0, 0, ZERO_ROOT, block.blockRoot, state);

    const enoughSupportCtx = makeContext(
      2 as Slot,
      block.blockRoot,
      blocks,
      latestMessagesFor(100, block.blockRoot, 0, 4),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );
    const lowSupportCtx = makeContext(
      2 as Slot,
      block.blockRoot,
      blocks,
      latestMessagesFor(100, block.blockRoot, 0, 2),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );

    expect(
      isOneConfirmed(
        enoughSupportCtx,
        store,
        createFastConfirmationCache(),
        {state, balances: state.effectiveBalanceIncrements},
        block.blockRoot,
        "current"
      )
    ).toBe(true);

    expect(
      isOneConfirmed(
        lowSupportCtx,
        store,
        createFastConfirmationCache(),
        {state, balances: state.effectiveBalanceIncrements},
        block.blockRoot,
        "current"
      )
    ).toBe(false);
  });

  it.each([
    {parentSlot: 4, blockSlot: 5, currentSlot: 6, threshold: 129_062_500_000n, support: 129},
    {parentSlot: 29, blockSlot: 30, currentSlot: 34, threshold: 433_562_500_000n, support: 433},
  ])(
    "isOneConfirmed compares support against the safety threshold in Gwei at slot $currentSlot",
    ({parentSlot, blockSlot, currentSlot, threshold, support}) => {
      const parent = makeBlock(parentSlot, ZERO_ROOT);
      const block = makeBlock(blockSlot, parent.blockRoot);
      const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, block];
      const state = withSlotCommittees(makeState(4330, 1, [blockSlot as Slot]));
      const balanceSource = {state, balances: state.effectiveBalanceIncrements};
      const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, block.blockRoot, state);
      const ctxWithSupport = (count: number) =>
        makeContext(
          currentSlot as Slot,
          block.blockRoot,
          blocks,
          latestMessagesFor(4330, block.blockRoot, 0, count),
          {epoch: 0, rootHex: ZERO_ROOT},
          state
        );
      const isConfirmed = (count: number): boolean =>
        isOneConfirmed(
          ctxWithSupport(count),
          store,
          createFastConfirmationCache(),
          balanceSource,
          block.blockRoot,
          "current"
        );

      expect(isConfirmed(support)).toBe(false);
      expect(isConfirmed(support + 1)).toBe(true);
      expect(
        computeSafetyThreshold(ctxWithSupport(0), store, createFastConfirmationCache(), balanceSource, block.blockRoot)
          .threshold
      ).toBe(threshold);
    }
  );

  it("willCurrentTargetBeJustified computes honest FFG support in Gwei", () => {
    const head = makeBlock(SLOTS_PER_EPOCH, ZERO_ROOT);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), head];
    const state = withSlotCommittees(makeState(4098, 1, [head.slot]));
    const store = makeStore(head.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, head.blockRoot, head.blockRoot, state);
    const isJustified = (targetVotes: number): boolean =>
      willCurrentTargetBeJustified(
        makeContext(
          (SLOTS_PER_EPOCH + 9) as Slot,
          head.blockRoot,
          blocks,
          latestMessagesFor(4098, head.blockRoot, 1, targetVotes),
          {epoch: 0, rootHex: ZERO_ROOT},
          state
        ),
        store,
        createFastConfirmationCache()
      );

    // Slots 32..40 hold 1154 ETH, so 3 * honest FFG support with 812 votes is 8194.5 ETH, short of 2 * 4098 ETH
    expect(isJustified(812)).toBe(false);
    expect(isJustified(813)).toBe(true);
  });

  it("isOneConfirmed returns false when execution validity is unknown", () => {
    const block = makeBlock(1, ZERO_ROOT, {executionStatus: ExecutionStatus.Syncing});
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), block];
    const state = makeState(100, 32, [1 as Slot]);
    const store = makeStore(ZERO_ROOT, ZERO_ROOT, ZERO_ROOT, 0, 0, ZERO_ROOT, block.blockRoot, state);
    const ctx = makeContext(
      2 as Slot,
      block.blockRoot,
      blocks,
      latestMessagesFor(100, block.blockRoot, 0),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );

    expect(
      isOneConfirmed(
        ctx,
        store,
        createFastConfirmationCache(),
        {state, balances: state.effectiveBalanceIncrements},
        block.blockRoot,
        "current"
      )
    ).toBe(false);
  });

  it("getNodeSupportBetweenSlots counts only votes for the requested payload variants of the root", () => {
    const parent = makeBlock(1, ZERO_ROOT);
    const child = makeBlock(2, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, child];
    const state = makeState(4, 32, [2 as Slot]);
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, child.blockRoot, state);
    // All four validators vote for the same root, split across its three gloas nodes
    const latestMessages = new Map([
      [0, {root: parent.blockRoot, epoch: 0, payloadStatus: PayloadStatus.FULL}],
      [1, {root: parent.blockRoot, epoch: 0, payloadStatus: PayloadStatus.FULL}],
      [2, {root: parent.blockRoot, epoch: 0, payloadStatus: PayloadStatus.EMPTY}],
      [3, {root: parent.blockRoot, epoch: 0, payloadStatus: PayloadStatus.PENDING}],
    ]);
    const ctx = makeContext(3 as Slot, child.blockRoot, blocks, latestMessages, {epoch: 0, rootHex: ZERO_ROOT}, state);

    const supportFor = (payloadStatuses: PayloadStatus[]): number =>
      getNodeSupportBetweenSlots(
        ctx,
        store,
        createFastConfirmationCache(),
        {state, balances: state.effectiveBalanceIncrements},
        parent.blockRoot,
        payloadStatuses,
        2 as Slot,
        2 as Slot
      );

    expect(supportFor([PayloadStatus.FULL])).toBe(64);
    expect(supportFor([PayloadStatus.EMPTY])).toBe(32);
    expect(supportFor([PayloadStatus.PENDING])).toBe(32);
    expect(supportFor([PayloadStatus.PENDING, PayloadStatus.FULL])).toBe(96);
    expect(supportFor([PayloadStatus.FULL, PayloadStatus.FULL])).toBe(64);
  });

  it("getNodeSupportBetweenSlots excludes slashed and inactive validators without reading them", () => {
    const parent = makeBlock(1, ZERO_ROOT);
    const child = makeBlock(2, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, child];
    // Validator 1 is slashed and validator 2 is inactive, both still sit in slot 2's committee
    const state = makeState(4, 32, [2 as Slot], [1], [2]);
    const getValidator = vi.spyOn(state, "getValidator");
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, child.blockRoot, state);
    const latestMessages = latestMessagesFor(4, parent.blockRoot, 0);
    const ctx = makeContext(3 as Slot, child.blockRoot, blocks, latestMessages, {epoch: 0, rootHex: ZERO_ROOT}, state);
    const cache = createFastConfirmationCache();

    const support = (): number =>
      getNodeSupportBetweenSlots(
        ctx,
        store,
        cache,
        {state, balances: state.effectiveBalanceIncrements},
        parent.blockRoot,
        [PayloadStatus.FULL],
        2 as Slot,
        2 as Slot
      );

    expect(support()).toBe(64);
    expect(support()).toBe(64);
    expect(getValidator).not.toHaveBeenCalled();
  });

  it("committee weight and total active balance count slashed validators but not inactive ones", () => {
    const parent = makeBlock(1, ZERO_ROOT);
    const child = makeBlock(2, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, child];
    // Validator 1 is slashed and validator 2 is inactive, both still sit in slot 2's committee
    const state = makeState(4, 32, [2 as Slot], [1], [2]);
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, child.blockRoot, state);
    const ctx = makeContext(3 as Slot, child.blockRoot, blocks, new Map(), {epoch: 0, rootHex: ZERO_ROOT}, state);
    const cache = createFastConfirmationCache();
    const balanceSource = {state, balances: state.effectiveBalanceIncrements};

    expect(computeCommitteeWeightBetweenSlots(ctx, store, cache, balanceSource, 2 as Slot, 2 as Slot)).toBe(gwei(96));
    expect(getTotalActiveBalance(balanceSource, cache)).toBe(96);
    // Proposer score follows calculate_committee_fraction, so it leaves the slashed validator out: 64, not 96
    expect(computeProposerScore(ctx, balanceSource, cache)).toBe(((gwei(64) / BigInt(SLOTS_PER_EPOCH)) * 40n) / 100n);
    expect(computeProposerScore(ctx, balanceSource, cache)).not.toBe(
      ((gwei(96) / BigInt(SLOTS_PER_EPOCH)) * 40n) / 100n
    );
  });

  it("vote scans exclude slashed validators without reading them", () => {
    const parent = makeBlock(1, ZERO_ROOT);
    const child = makeBlock(2, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, child];
    const state = makeState(4, 32, [2 as Slot], [1]);
    const getValidator = vi.spyOn(state, "getValidator");
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, child.blockRoot, state);
    const latestMessages = latestMessagesFor(4, child.blockRoot, 0);
    const ctx = makeContext(3 as Slot, child.blockRoot, blocks, latestMessages, {epoch: 0, rootHex: ZERO_ROOT}, state);
    const cache = createFastConfirmationCache();

    expect(
      getAttestationScore(ctx, cache, {state, balances: state.effectiveBalanceIncrements}, parent.blockRoot, "current")
    ).toBe(96);
    expect(getCurrentTargetScore(ctx, store, cache)).toBe(96);
    expect(getValidator).not.toHaveBeenCalled();
  });

  it.each([
    {name: "EMPTY", extended: PayloadStatus.EMPTY, other: PayloadStatus.FULL},
    {name: "FULL", extended: PayloadStatus.FULL, other: PayloadStatus.EMPTY},
  ])("computeEmptySlotSupportDiscount discounts PENDING(P) and $name(P) the block extends", ({extended, other}) => {
    // Block B at slot 3 extends a payload node of P; slot 2 is empty. P is a gloas block, so its default node is PENDING
    const parent = makeBlock(1, ZERO_ROOT, {payloadStatus: PayloadStatus.PENDING});
    const block = makeBlock(3, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, block];
    const state = makeState(4, 32, [2 as Slot]);
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, block.blockRoot, state);
    const balanceSource = {state, balances: state.effectiveBalanceIncrements};

    const discountFor = (votes: Map<ValidatorIndex, {root: RootHex; epoch: Epoch; payloadStatus: PayloadStatus}>) =>
      computeEmptySlotSupportDiscount(
        {
          ...makeContext(4 as Slot, block.blockRoot, blocks, votes, {epoch: 0, rootHex: ZERO_ROOT}, state),
          getParentNodePayloadStatus: () => extended,
        },
        store,
        createFastConfirmationCache(),
        balanceSource,
        block.blockRoot
      );

    const voteFor = (payloadStatus: PayloadStatus) => ({root: parent.blockRoot, epoch: 0 as Epoch, payloadStatus});
    const ctx = makeContext(4 as Slot, block.blockRoot, blocks, new Map(), {epoch: 0, rootHex: ZERO_ROOT}, state);
    const adversarialWeight = computeAdversarialWeight(
      ctx,
      store,
      createFastConfirmationCache(),
      balanceSource,
      2 as Slot,
      2 as Slot
    );
    expect(adversarialWeight).toBe(gwei(32));

    // Votes on PENDING(P) and on the payload node B extends are both discounted
    expect(
      discountFor(
        new Map([
          [0, voteFor(PayloadStatus.PENDING)],
          [1, voteFor(extended)],
          [2, voteFor(extended)],
          [3, voteFor(other)],
        ])
      )
    ).toBe(gwei(96) - adversarialWeight);

    // Votes on the other payload node count against B, so there is nothing to discount
    expect(
      discountFor(
        new Map([
          [0, voteFor(other)],
          [1, voteFor(other)],
          [2, voteFor(other)],
          [3, voteFor(other)],
        ])
      )
    ).toBe(0n);
  });

  it("getEquivocationScore returns 0 when there are no equivocators", () => {
    const parent = makeBlock(1, ZERO_ROOT);
    const child = makeBlock(2, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, child];
    const state = makeState(4, 32, [2 as Slot]);
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, child.blockRoot, state);
    // No equivocating indices, even though slot 2's committee has 4 participants -> score is 0.
    const ctx = makeContext(3 as Slot, child.blockRoot, blocks, new Map(), {epoch: 0, rootHex: ZERO_ROOT}, state);

    const score = getEquivocationScore(
      ctx,
      store,
      createFastConfirmationCache(),
      {state, balances: state.effectiveBalanceIncrements},
      2 as Slot,
      2 as Slot
    );

    expect(score).toBe(0);
  });

  it("getEquivocationScore sums balances of equivocating validators in the slot range", () => {
    const parent = makeBlock(1, ZERO_ROOT);
    const child = makeBlock(2, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, child];
    const state = makeState(4, 32, [2 as Slot]);
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, child.blockRoot, state);
    // Validators 1 and 3 equivocate and are both in slot 2's committee, so each contributes its 32 balance.
    const ctx = makeContext(
      3 as Slot,
      child.blockRoot,
      blocks,
      new Map(),
      {epoch: 0, rootHex: ZERO_ROOT},
      state,
      [1, 3]
    );

    const score = getEquivocationScore(
      ctx,
      store,
      createFastConfirmationCache(),
      {state, balances: state.effectiveBalanceIncrements},
      2 as Slot,
      2 as Slot
    );

    expect(score).toBe(64);
  });

  it("getEquivocationScore counts slashed equivocators but not inactive ones", () => {
    const parent = makeBlock(1, ZERO_ROOT);
    const child = makeBlock(2, parent.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), parent, child];
    // Validator 1 is slashed but still active, validator 2 is inactive
    const state = makeState(4, 32, [2 as Slot], [1], [2]);
    const store = makeStore(parent.blockRoot, ZERO_ROOT, ZERO_ROOT, 0, 0, parent.blockRoot, child.blockRoot, state);
    const ctx = makeContext(
      3 as Slot,
      child.blockRoot,
      blocks,
      new Map(),
      {epoch: 0, rootHex: ZERO_ROOT},
      state,
      [1, 2, 3]
    );

    const score = getEquivocationScore(
      ctx,
      store,
      createFastConfirmationCache(),
      {state, balances: state.effectiveBalanceIncrements},
      2 as Slot,
      2 as Slot
    );

    expect(score).toBe(64);
  });

  it("isConfirmedChainSafe fails when a block in the confirmed chain cannot be re-confirmed", () => {
    const observed = makeBlock(SLOTS_PER_EPOCH - 2, ZERO_ROOT);
    const confirmed = makeBlock(SLOTS_PER_EPOCH - 1, observed.blockRoot);
    const head = makeBlock(SLOTS_PER_EPOCH, confirmed.blockRoot);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), observed, confirmed, head];
    const state = makeState(100, 32, [confirmed.slot]);
    const store = makeStore(
      confirmed.blockRoot,
      ZERO_ROOT,
      observed.blockRoot,
      0,
      0,
      confirmed.blockRoot,
      head.blockRoot,
      state
    );
    const ctx = makeContext(
      (SLOTS_PER_EPOCH + 1) as Slot,
      head.blockRoot,
      blocks,
      latestMessagesFor(100, observed.blockRoot, 0, 2),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );

    expect(isConfirmedChainSafe(ctx, store, createFastConfirmationCache(), confirmed.blockRoot)).toBe(false);
  });

  it("runFastConfirmationRules resets to finalized when the confirmed block is unavailable", () => {
    const state = makeState(16, 32, [1 as Slot]);
    const store = makeStore(rootFromNumber(99), ZERO_ROOT, ZERO_ROOT, 0, 0, ZERO_ROOT, ZERO_ROOT, state);
    const ctx = makeContext(
      1 as Slot,
      ZERO_ROOT,
      [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT})],
      new Map(),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );
    const snapshot = makeSnapshot(
      1 as Slot,
      0,
      ZERO_ROOT,
      rootFromNumber(99),
      null,
      null,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      ZERO_ROOT,
      0
    );

    const result = runFastConfirmationRules(snapshot, ctx, store, createFastConfirmationCache());

    expect(result.confirmedRoot).toBe(ZERO_ROOT);
    expect(result.didReset).toBe(true);
    expect(result.didReorg).toBe(false);
    expect(result.didFallback).toBe(true);
    expect(result.didRestart).toBe(false);
  });

  it("runFastConfirmationRules advances to observed justified at epoch start", () => {
    const confirmed = makeBlock(SLOTS_PER_EPOCH - 2, ZERO_ROOT);
    const observed = makeBlock(SLOTS_PER_EPOCH - 1, confirmed.blockRoot);
    const head = makeBlock(SLOTS_PER_EPOCH, observed.blockRoot, {
      unrealizedJustifiedEpoch: 0,
      unrealizedJustifiedRoot: observed.blockRoot,
    });
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), confirmed, observed, head];
    const state = makeState(32, 32, [head.slot]);
    const store = makeStore(
      confirmed.blockRoot,
      ZERO_ROOT,
      observed.blockRoot,
      0,
      0,
      observed.blockRoot,
      head.blockRoot,
      state
    );
    const ctx = makeContext(
      SLOTS_PER_EPOCH as Slot,
      head.blockRoot,
      blocks,
      new Map(),
      {epoch: 0, rootHex: observed.blockRoot},
      state
    );

    const cache = createFastConfirmationCache();
    const snapshot = buildFastConfirmationSnapshot(ctx, store, cache);
    const result = runFastConfirmationRules(snapshot, ctx, store, cache);

    expect(result.confirmedRoot).toBe(observed.blockRoot);
    expect(result.didReset).toBe(true);
    expect(result.didReorg).toBe(false);
    // Confirmation advanced forward to the observed justified checkpoint, which is a restart
    // and not a fallback to finality even though a reset happened earlier in the pipeline
    expect(result.didFallback).toBe(false);
    expect(result.didRestart).toBe(true);
  });

  it("findLatestConfirmedDescendant falls back to loop 2 when previousSlotHead is on a sibling branch", () => {
    const confirmed = makeBlock(SLOTS_PER_EPOCH - 2, ZERO_ROOT);
    const previousEpochCandidate = makeBlock(SLOTS_PER_EPOCH - 1, confirmed.blockRoot, {
      unrealizedJustifiedEpoch: 0,
      unrealizedJustifiedRoot: ZERO_ROOT,
    });
    const previousSlotHead = makeBlock(SLOTS_PER_EPOCH - 1, confirmed.blockRoot, {
      blockRoot: rootFromNumber(10_000),
      unrealizedJustifiedEpoch: 0,
      unrealizedJustifiedRoot: ZERO_ROOT,
    });
    const currentEpochBlock = makeBlock(SLOTS_PER_EPOCH, previousEpochCandidate.blockRoot, {
      justifiedEpoch: 0,
      justifiedRoot: ZERO_ROOT,
      unrealizedJustifiedEpoch: 0,
      unrealizedJustifiedRoot: ZERO_ROOT,
    });
    const head = makeBlock(SLOTS_PER_EPOCH + 1, currentEpochBlock.blockRoot, {
      justifiedEpoch: 0,
      justifiedRoot: ZERO_ROOT,
      unrealizedJustifiedEpoch: 0,
      unrealizedJustifiedRoot: ZERO_ROOT,
    });
    const blocks = [
      makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}),
      confirmed,
      previousEpochCandidate,
      previousSlotHead,
      currentEpochBlock,
      head,
    ];
    const state = makeState(100, 32, [previousEpochCandidate.slot, currentEpochBlock.slot, head.slot]);
    const store = makeStore(
      confirmed.blockRoot,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      0,
      previousSlotHead.blockRoot,
      head.blockRoot,
      state
    );
    const ctx = makeContext(
      (SLOTS_PER_EPOCH + 2) as Slot,
      head.blockRoot,
      blocks,
      latestMessagesFor(100, previousEpochCandidate.blockRoot, 1, 100),
      {epoch: 1, rootHex: currentEpochBlock.blockRoot},
      state
    );

    const snapshot = makeSnapshot(
      (SLOTS_PER_EPOCH + 2) as Slot,
      1,
      head.blockRoot,
      confirmed.blockRoot,
      confirmed.slot,
      0,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      null,
      null
    );

    const newConfirmed = findLatestConfirmedDescendant(
      snapshot,
      ctx,
      store,
      createFastConfirmationCache(),
      confirmed.blockRoot
    );

    expect(newConfirmed).toBe(previousEpochCandidate.blockRoot);
  });

  it("runFastConfirmationRules resets when the confirmed block is not an ancestor of head", () => {
    const confirmed = makeBlock(SLOTS_PER_EPOCH - 1, ZERO_ROOT);
    const head = makeBlock(SLOTS_PER_EPOCH, rootFromNumber(999));
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), confirmed, head];
    const state = makeState(32, 32, [head.slot]);
    const store = makeStore(
      confirmed.blockRoot,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      0,
      confirmed.blockRoot,
      head.blockRoot,
      state
    );
    const ctx = makeContext(
      SLOTS_PER_EPOCH as Slot,
      head.blockRoot,
      blocks,
      new Map(),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );
    const snapshot = makeSnapshot(
      SLOTS_PER_EPOCH as Slot,
      1,
      head.blockRoot,
      confirmed.blockRoot,
      confirmed.slot,
      0,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      ZERO_ROOT,
      0
    );

    const result = runFastConfirmationRules(snapshot, ctx, store, createFastConfirmationCache());

    expect(result.confirmedRoot).toBe(ZERO_ROOT);
    expect(result.didReset).toBe(true);
    // Confirmed block is no longer an ancestor of head, the later descendant rule overwrites
    // `reason` but `didReorg` must still be reported from the reset that happened earlier
    expect(result.didReorg).toBe(true);
    expect(result.didFallback).toBe(true);
    expect(result.didRestart).toBe(false);
  });

  it("runFastConfirmationRules reports a reorg when the confirmed block is both epoch-behind and not an ancestor of head", () => {
    const confirmed = makeBlock(SLOTS_PER_EPOCH - 1, ZERO_ROOT);
    const head = makeBlock(2 * SLOTS_PER_EPOCH, rootFromNumber(999));
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), confirmed, head];
    const state = makeState(32, 32, [head.slot]);
    const store = makeStore(
      confirmed.blockRoot,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      0,
      confirmed.blockRoot,
      head.blockRoot,
      state
    );
    const ctx = makeContext(
      (2 * SLOTS_PER_EPOCH) as Slot,
      head.blockRoot,
      blocks,
      new Map(),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );
    const snapshot = makeSnapshot(
      (2 * SLOTS_PER_EPOCH) as Slot,
      2,
      head.blockRoot,
      confirmed.blockRoot,
      confirmed.slot,
      0,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      ZERO_ROOT,
      0
    );

    const result = runFastConfirmationRules(snapshot, ctx, store, createFastConfirmationCache());

    expect(result.confirmedRoot).toBe(ZERO_ROOT);
    expect(result.didReset).toBe(true);
    // `resetIfBehindOrNotAncestorOrUnsafe` records `ResetBehind` (it takes precedence over
    // `ResetNotAncestor`), but the reorg must still be detected from ancestry
    expect(result.didReorg).toBe(true);
    expect(result.didFallback).toBe(true);
    expect(result.didRestart).toBe(false);
  });

  it("runFastConfirmationRules only resets an unsafe confirmed chain at epoch start", () => {
    const confirmed = makeBlock(SLOTS_PER_EPOCH - 1, ZERO_ROOT);
    const head = makeBlock(SLOTS_PER_EPOCH, confirmed.blockRoot);
    const nonAncestorObserved = makeBlock(SLOTS_PER_EPOCH - 1, ZERO_ROOT, {blockRoot: rootFromNumber(4242)});
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), confirmed, head, nonAncestorObserved];
    const state = makeState(32, 32, [confirmed.slot]);
    const store = makeStore(
      confirmed.blockRoot,
      ZERO_ROOT,
      nonAncestorObserved.blockRoot,
      0,
      0,
      confirmed.blockRoot,
      head.blockRoot,
      state
    );
    const ctx = makeContext(
      (SLOTS_PER_EPOCH + 1) as Slot,
      head.blockRoot,
      blocks,
      latestMessagesFor(32, confirmed.blockRoot, 0, 1),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );

    const midEpochResult = runFastConfirmationRules(
      makeSnapshot(
        (SLOTS_PER_EPOCH + 1) as Slot,
        1,
        head.blockRoot,
        confirmed.blockRoot,
        confirmed.slot,
        0,
        ZERO_ROOT,
        nonAncestorObserved.blockRoot,
        0,
        ZERO_ROOT,
        0
      ),
      ctx,
      store,
      createFastConfirmationCache()
    );

    const epochStartResult = runFastConfirmationRules(
      makeSnapshot(
        SLOTS_PER_EPOCH as Slot,
        1,
        head.blockRoot,
        confirmed.blockRoot,
        confirmed.slot,
        0,
        ZERO_ROOT,
        nonAncestorObserved.blockRoot,
        0,
        ZERO_ROOT,
        0
      ),
      ctx,
      store,
      createFastConfirmationCache()
    );

    expect(midEpochResult.confirmedRoot).toBe(confirmed.blockRoot);
    expect(midEpochResult.didReset).toBe(false);
    expect(epochStartResult.confirmedRoot).toBe(ZERO_ROOT);
    expect(epochStartResult.didReset).toBe(true);
    expect(epochStartResult.reason).toBe(FastConfirmationDecisionReason.ConfirmedDescendant);
    // `reason` is the final advancement; `resetReason` surfaces the originating reset cause.
    expect(epochStartResult.resetReason).toBe(FastConfirmationDecisionReason.ResetChainUnsafe);
  });

  it("runFastConfirmationRules keeps the confirmed block when the next descendant is not one-confirmed", () => {
    const confirmed = makeBlock(SLOTS_PER_EPOCH - 1, ZERO_ROOT);
    const head = makeBlock(SLOTS_PER_EPOCH, confirmed.blockRoot, {
      justifiedEpoch: 0,
      justifiedRoot: ZERO_ROOT,
      unrealizedJustifiedEpoch: 0,
      unrealizedJustifiedRoot: ZERO_ROOT,
    });
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT}), confirmed, head];
    const state = makeState(100, 32, [head.slot]);
    const store = makeStore(
      confirmed.blockRoot,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      0,
      confirmed.blockRoot,
      head.blockRoot,
      state
    );
    const ctx = makeContext(
      (SLOTS_PER_EPOCH + 1) as Slot,
      head.blockRoot,
      blocks,
      latestMessagesFor(100, head.blockRoot, 1, 2),
      {epoch: 0, rootHex: ZERO_ROOT},
      state
    );
    const snapshot = makeSnapshot(
      (SLOTS_PER_EPOCH + 1) as Slot,
      1,
      head.blockRoot,
      confirmed.blockRoot,
      confirmed.slot,
      0,
      ZERO_ROOT,
      ZERO_ROOT,
      0,
      ZERO_ROOT,
      0
    );

    const result = runFastConfirmationRules(snapshot, ctx, store, createFastConfirmationCache());

    expect(result.confirmedRoot).toBe(confirmed.blockRoot);
    expect(result.didReset).toBe(false);
  });

  it("snapshots the greatest unrealized checkpoint at the last slot of the epoch", () => {
    const state = makeState(2, 32, [SLOTS_PER_EPOCH as Slot]);
    const previousObservedRoot = rootFromNumber(1);
    const currentObservedRoot = rootFromNumber(2);
    const greatestUnrealizedRoot = rootFromNumber(3);
    const unrealizedBalances = new Uint16Array([48, 64]);
    const store = makeStore(ZERO_ROOT, previousObservedRoot, currentObservedRoot, 0, 0, ZERO_ROOT, ZERO_ROOT, state, {
      previousGreatestUnrealizedRoot: rootFromNumber(99),
      previousGreatestUnrealizedEpoch: 0,
    });
    const ctx = makeContext(
      (SLOTS_PER_EPOCH - 1) as Slot,
      ZERO_ROOT,
      [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT})],
      new Map(),
      {epoch: 0, rootHex: greatestUnrealizedRoot},
      state,
      [],
      unrealizedBalances
    );

    new FastConfirmationRule(store, null).onSlotStartAfterPastAttestationsApplied(ctx);

    expect(store.previousEpochGreatestUnrealizedCheckpoint.rootHex).toBe(greatestUnrealizedRoot);
    expect(store.previousEpochGreatestUnrealizedCheckpoint.epoch).toBe(0);
    expect(store.previousEpochGreatestUnrealizedBalances).toBe(unrealizedBalances);
    expect(store.currentEpochObservedJustifiedCheckpoint.rootHex).toBe(currentObservedRoot);
    expect(store.previousEpochObservedJustifiedCheckpoint.rootHex).toBe(previousObservedRoot);
  });

  it("rotates observed justified checkpoints from the stored greatest unrealized snapshot at epoch start", () => {
    const state = makeState(2, 32, [SLOTS_PER_EPOCH as Slot]);
    const previousObservedRoot = rootFromNumber(11);
    const currentObservedRoot = rootFromNumber(12);
    const greatestUnrealizedRoot = rootFromNumber(13);
    const currentObservedBalances = new Uint16Array([32, 32]);
    const greatestUnrealizedBalances = new Uint16Array([48, 64]);
    const store = makeStore(ZERO_ROOT, previousObservedRoot, currentObservedRoot, 0, 0, ZERO_ROOT, ZERO_ROOT, state, {
      currentObservedBalances,
      previousGreatestUnrealizedRoot: greatestUnrealizedRoot,
      previousGreatestUnrealizedEpoch: 0,
      previousGreatestUnrealizedBalances: greatestUnrealizedBalances,
    });
    const ctx = makeContext(
      SLOTS_PER_EPOCH as Slot,
      ZERO_ROOT,
      [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT})],
      new Map(),
      {epoch: 1, rootHex: rootFromNumber(99)},
      state,
      []
    );

    new FastConfirmationRule(store, null).onSlotStartAfterPastAttestationsApplied(ctx);

    expect(store.previousEpochObservedJustifiedCheckpoint.rootHex).toBe(currentObservedRoot);
    expect(store.currentEpochObservedJustifiedCheckpoint.rootHex).toBe(greatestUnrealizedRoot);
    expect(store.previousEpochObservedJustifiedBalances).toBe(currentObservedBalances);
    expect(store.currentEpochObservedJustifiedBalances).toBe(greatestUnrealizedBalances);
  });

  it("keeps slashed active validators in the weights after the checkpoint state leaves the cache", () => {
    // Validator 1 is slashed but still active: the spec weights count it, the vote balances do not
    const state = makeState(4, 32, [], [1]);
    const greatestUnrealizedRoot = rootFromNumber(21);
    const store = makeStore(ZERO_ROOT, ZERO_ROOT, ZERO_ROOT, 0, 0, ZERO_ROOT, ZERO_ROOT, state);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT})];
    const unrealized = {epoch: 0, rootHex: greatestUnrealizedRoot};
    const zeroInactiveBalances = state.getEffectiveBalanceIncrementsZeroInactive();
    const rule = new FastConfirmationRule(store, null);
    for (const slot of [SLOTS_PER_EPOCH - 1, SLOTS_PER_EPOCH] as Slot[]) {
      const ctx = makeContext(slot, ZERO_ROOT, blocks, new Map(), unrealized, state, [], zeroInactiveBalances);
      rule.onSlotStartAfterPastAttestationsApplied(ctx);
    }
    expect(store.currentEpochObservedJustifiedCheckpoint.rootHex).toBe(greatestUnrealizedRoot);

    // The checkpoint state leaves the cache, the head state stays
    store.stateGetter = (opts) => (opts.checkpoint ? null : state);
    const ctx = makeContext((SLOTS_PER_EPOCH + 3) as Slot, ZERO_ROOT, blocks, new Map(), unrealized, state);
    const cache = createFastConfirmationCache();
    const balanceSource = getCurrentBalanceSource(store, cache);
    const startSlot = (SLOTS_PER_EPOCH + 1) as Slot;
    const endSlot = (SLOTS_PER_EPOCH + 2) as Slot;

    expect(balanceSource.state).toBeNull();
    expect(getTotalActiveBalance(balanceSource, cache)).toBe(4 * 32);
    expect(computeCommitteeWeightBetweenSlots(ctx, store, cache, balanceSource, startSlot, endSlot)).toBe(gwei(4 * 32));
  });

  it("keeps the active balances snapshot when the same evicted checkpoint rotates again", () => {
    // Validator 1 is slashed but still active: the spec weights count it, the vote balances do not
    const state = makeState(4, 32, [], [1]);
    const greatestUnrealizedRoot = rootFromNumber(21);
    const store = makeStore(ZERO_ROOT, ZERO_ROOT, ZERO_ROOT, 0, 0, ZERO_ROOT, ZERO_ROOT, state);
    const blocks = [makeBlock(0, ZERO_ROOT, {blockRoot: ZERO_ROOT})];
    const unrealized = {epoch: 0, rootHex: greatestUnrealizedRoot};
    const zeroInactiveBalances = state.getEffectiveBalanceIncrementsZeroInactive();
    const rule = new FastConfirmationRule(store, null);
    const rotate = (epoch: number): void => {
      for (const slot of [(epoch + 1) * SLOTS_PER_EPOCH - 1, (epoch + 1) * SLOTS_PER_EPOCH] as Slot[]) {
        const ctx = makeContext(slot, ZERO_ROOT, blocks, new Map(), unrealized, state, [], zeroInactiveBalances);
        rule.onSlotStartAfterPastAttestationsApplied(ctx);
      }
    };

    // First rotation takes the snapshot while the checkpoint state is cached
    rotate(0);
    // The checkpoint state leaves the cache, then the same checkpoint rotates again
    store.stateGetter = (opts) => (opts.checkpoint ? null : state);
    rotate(1);
    expect(store.currentEpochObservedJustifiedCheckpoint.rootHex).toBe(greatestUnrealizedRoot);

    const ctx = makeContext((2 * SLOTS_PER_EPOCH + 3) as Slot, ZERO_ROOT, blocks, new Map(), unrealized, state);
    const cache = createFastConfirmationCache();
    const balanceSource = getCurrentBalanceSource(store, cache);
    const startSlot = (2 * SLOTS_PER_EPOCH + 1) as Slot;
    const endSlot = (2 * SLOTS_PER_EPOCH + 2) as Slot;

    expect(balanceSource.state).toBeNull();
    expect(getTotalActiveBalance(balanceSource, cache)).toBe(4 * 32);
    expect(computeCommitteeWeightBetweenSlots(ctx, store, cache, balanceSource, startSlot, endSlot)).toBe(gwei(4 * 32));
  });
});
