import {mainnetChainConfig, minimalChainConfig} from "@lodestar/config/configs";
import {ACTIVE_PRESET, MAX_PENDING_DEPOSITS_PER_EPOCH, PresetName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {describe, expect, it} from "vitest";
import {
  type BalanceSource,
  type BlockSummary,
  ExecutionStatus,
  ForkChoice,
  NO_BLOCK,
  NO_NODE,
  PayloadStatus,
  type StateProvider,
} from "../src/fork-choice.js";
import bindings from "../src/index.js";

const chainConfig = ACTIVE_PRESET === PresetName.minimal ? minimalChainConfig : mainnetChainConfig;
const VALIDATOR_COUNT = 8;
const GWEI_PER_VALIDATOR = 32_000_000_000n;

function root(tag: number): Uint8Array {
  const out = new Uint8Array(32);
  out[0] = tag;
  return out;
}

const ANCHOR = root(1);
const anchorCheckpoint = {epoch: 0, root: ANCHOR};
const anchorSlashingCheckpoint = {epoch: 0n, root: ANCHOR};

function summary(tag: number, parent: Uint8Array, slot: number, extra?: Partial<BlockSummary>): BlockSummary {
  return {
    executionStatus: ExecutionStatus.PreMerge,
    finalizedCheckpoint: anchorCheckpoint,
    justifiedCheckpoint: anchorCheckpoint,
    parentRoot: parent,
    proposerIndex: 0,
    root: root(tag),
    slot,
    stateRoot: root(0xf0 + tag),
    unrealizedFinalizedCheckpoint: anchorCheckpoint,
    unrealizedJustifiedCheckpoint: anchorCheckpoint,
    validatorCount: VALIDATOR_COUNT,
    ...extra,
  };
}

function createForkChoice(provider?: Partial<StateProvider>): ForkChoice {
  return new ForkChoice(new bindings.BeaconConfig(chainConfig, new Uint8Array(32)), 0, summary(1, root(0), 0), {
    justifiedBalances: () => new Uint16Array(VALIDATOR_COUNT).fill(32),
    slotCommitteeMembers: () => new Uint32Array(0),
    ...provider,
  });
}

function pendingNode(blockIndex: number): number {
  return blockIndex * 3 + PayloadStatus.Pending;
}

describe("ForkChoice", () => {
  it("starts at the anchor", () => {
    const forkChoice = createForkChoice();
    expect(forkChoice.blockCount).toBe(1);
    expect(forkChoice.currentSlot).toBe(0);
    expect(forkChoice.getHead()).toBe(pendingNode(0));
    expect(forkChoice.blockIndex(ANCHOR)).toBe(0);
    expect(forkChoice.blockIndex(root(9))).toBeUndefined();
    expect(forkChoice.parentNode(0)).toBeUndefined();
    expect(forkChoice.justifiedTotalBalance).toBe(BigInt(VALIDATOR_COUNT) * GWEI_PER_VALIDATOR);
    const {justified, finalized} = forkChoice.checkpoints();
    expect(justified).toEqual(anchorCheckpoint);
    expect(finalized).toEqual(anchorCheckpoint);
  });

  it("starts from an anchor state past its block", () => {
    const blockSlot = 2 * SLOTS_PER_EPOCH - 1;
    const stateSlot = 2 * SLOTS_PER_EPOCH + 1;
    const config = new bindings.BeaconConfig(chainConfig, new Uint8Array(32));
    const provider: StateProvider = {
      justifiedBalances: () => new Uint16Array(VALIDATOR_COUNT).fill(32),
      slotCommitteeMembers: () => new Uint32Array(0),
    };
    const forkChoice = new ForkChoice(config, 0, {...summary(1, root(0), blockSlot), stateSlot}, provider);

    expect(forkChoice.currentSlot).toBe(stateSlot);
    expect(forkChoice.checkpoints().finalized).toEqual({epoch: 3, root: ANCHOR});
    expect(forkChoice.getAncestor(pendingNode(0), blockSlot)).toBe(pendingNode(0));
    expect(forkChoice.getAncestor(pendingNode(0), blockSlot - 1)).toBeUndefined();
    expect(
      () => new ForkChoice(config, 0, {...summary(1, root(0), blockSlot), stateSlot: blockSlot - 1}, provider)
    ).toThrow("AnchorStateBeforeBlock");
  });

  it("starts from an unfinalized anchor at its own checkpoints", () => {
    const finalized = {epoch: 1, root: root(0x0f)};
    const justified = {epoch: 2, root: root(0x0a)};
    const anchorSlot = 3 * SLOTS_PER_EPOCH + 2;
    const checkpoints = {
      finalizedCheckpoint: finalized,
      justifiedCheckpoint: justified,
      unrealizedFinalizedCheckpoint: finalized,
      unrealizedJustifiedCheckpoint: justified,
    };
    const config = new bindings.BeaconConfig(chainConfig, new Uint8Array(32));
    const provider: StateProvider = {
      justifiedBalances: () => new Uint16Array(VALIDATOR_COUNT).fill(32),
      slotCommitteeMembers: () => new Uint32Array(0),
    };
    const anchor = summary(1, root(0x0b), anchorSlot, checkpoints);
    const ancestors = [
      {root: finalized.root, slot: SLOTS_PER_EPOCH},
      {root: justified.root, slot: 2 * SLOTS_PER_EPOCH},
      {root: root(0x0b), slot: anchorSlot - 1},
    ];
    const forkChoice = new ForkChoice(config, 0, anchor, provider, ancestors);

    expect(forkChoice.blockCount).toBe(4);
    expect(forkChoice.blockIndex(finalized.root)).toBe(0);
    expect(forkChoice.getHead()).toBe(pendingNode(3));
    expect(forkChoice.parentNode(3)).toBe(pendingNode(2));
    expect(forkChoice.checkpoints().justified).toEqual(justified);
    expect(forkChoice.checkpoints().finalized).toEqual(finalized);

    forkChoice.onTick(forkChoice.timeAtSlotMs(anchorSlot + 1));
    expect(forkChoice.onBlock(summary(0x20, ANCHOR, anchorSlot + 1, checkpoints))).toBe(4);
    expect(forkChoice.getHead()).toBe(pendingNode(4));

    expect(() => new ForkChoice(config, 0, anchor, provider, ancestors.slice(1))).toThrow(
      "AnchorCheckpointNotAncestor"
    );
    const tooMany = Array.from({length: 6 * SLOTS_PER_EPOCH + 3}, () => ancestors[0]);
    expect(() => new ForkChoice(config, 0, anchor, provider, tooMany)).toThrow("TooManyAnchorAncestors");
    const unrealizedAhead = {...anchor, unrealizedJustifiedCheckpoint: {epoch: 3, root: root(0x0b)}};
    expect(() => new ForkChoice(config, 0, unrealizedAhead, provider, ancestors)).toThrow(
      "AnchorUnrealizedCheckpointMismatch"
    );
  });

  it("asks the provider for the anchor's justified balances", () => {
    const calls: {epoch: number; root: Uint8Array}[] = [];
    createForkChoice({
      justifiedBalances: (epoch, checkpointRoot) => {
        calls.push({epoch, root: checkpointRoot.slice()});
        return new Uint16Array(VALIDATOR_COUNT).fill(32);
      },
    });
    expect(calls).toEqual([anchorCheckpoint]);
  });

  it("propagates a provider failure", () => {
    expect(() =>
      createForkChoice({
        justifiedBalances: () => {
          throw Error("no state");
        },
      })
    ).toThrow("no state");
  });

  it("follows votes once their slot is past", () => {
    const forkChoice = createForkChoice();
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    // Late arrivals, so neither block is boosted
    const late = {arrivalMsIntoSlot: chainConfig.SLOT_DURATION_MS - 1};
    expect(forkChoice.onBlock(summary(0x0a, ANCHOR, 1, late))).toBe(1);
    expect(forkChoice.onBlock(summary(0x0b, ANCHOR, 1, late))).toBe(2);
    expect(forkChoice.parentNode(2)).toBe(pendingNode(0));
    // Without votes the higher root wins
    expect(forkChoice.getHead()).toBe(pendingNode(2));

    forkChoice.onAttestation(1, 0, root(0x0a), 0, ANCHOR, Uint32Array.from([0, 1, 2]), false);
    expect(forkChoice.queuedVoteCount).toBe(3);
    expect(forkChoice.getHead()).toBe(pendingNode(2));
    expect(forkChoice.voteChangesTotal).toBe(0);

    forkChoice.onTick(forkChoice.timeAtSlotMs(2));
    expect(forkChoice.queuedVoteCount).toBe(0);
    expect(forkChoice.getHead()).toBe(pendingNode(1));
    expect(forkChoice.voteChangesTotal).toBe(3);
    expect(forkChoice.weights()[pendingNode(1)]).toBe(3n * GWEI_PER_VALIDATOR);
    expect(forkChoice.attestationScores()[pendingNode(0)]).toBe(3n * GWEI_PER_VALIDATOR);
    expect(forkChoice.bestChildren()[pendingNode(0)]).toBe(pendingNode(1));
    expect(forkChoice.bestChildren()[pendingNode(1)]).toBe(NO_NODE);

    const {slots, nodes} = forkChoice.latestMessages();
    expect(Array.from(nodes)).toEqual([pendingNode(1), pendingNode(1), pendingNode(1)]);
    expect(Array.from(slots)).toEqual([1, 1, 1]);
    expect(forkChoice.viableHeads().map((head) => head.root[0])).toEqual([0x0a, 0x0b]);
  });

  it("judges timeliness by the arrival time it is given", () => {
    const forkChoice = createForkChoice();
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    const late = forkChoice.onBlock(summary(0x0a, ANCHOR, 1, {arrivalMsIntoSlot: chainConfig.SLOT_DURATION_MS - 1}));
    const timely = forkChoice.onBlock(summary(0x0b, ANCHOR, 1, {arrivalMsIntoSlot: 0}));
    expect(forkChoice.blockTimeliness(late)).toEqual([false, false]);
    expect(forkChoice.blockTimeliness(timely)).toEqual([true, true]);
    expect(Array.from(forkChoice.proposerBoostRoot)).toEqual(Array.from(root(0x0b)));
  });

  it("does not move time backwards", () => {
    const forkChoice = createForkChoice();
    forkChoice.onTick(forkChoice.timeAtSlotMs(3));
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    expect(forkChoice.currentSlot).toBe(3);
  });

  it("discounts equivocating validators", () => {
    const forkChoice = createForkChoice();
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    forkChoice.onBlock(summary(0x0a, ANCHOR, 1));
    forkChoice.onBlock(summary(0x0b, ANCHOR, 1));
    forkChoice.onTick(forkChoice.timeAtSlotMs(2));
    forkChoice.onAttestation(1, 0, root(0x0a), 0, ANCHOR, Uint32Array.from([0, 1]), false);
    expect(forkChoice.getHead()).toBe(pendingNode(1));

    const data = {index: 0n, slot: 1n, source: anchorSlashingCheckpoint, target: anchorSlashingCheckpoint};
    forkChoice.onAttesterSlashing(
      {...data, beaconBlockRoot: root(0x0a)},
      Uint32Array.from([0, 1]),
      {...data, beaconBlockRoot: root(0x0b)},
      Uint32Array.from([0, 1, 5])
    );
    expect(forkChoice.equivocatingCount).toBe(2);
    expect(forkChoice.getHead()).toBe(pendingNode(2));

    expect(() =>
      forkChoice.onAttesterSlashing(
        {...data, beaconBlockRoot: root(0x0a)},
        Uint32Array.from([3]),
        {...data, beaconBlockRoot: root(0x0a)},
        Uint32Array.from([3])
      )
    ).toThrow("NotSlashableAttestationData");
  });

  it("discounts validators slashed with slots and epochs above 2^53", () => {
    const forkChoice = createForkChoice();
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    forkChoice.onBlock(summary(0x0a, ANCHOR, 1));
    forkChoice.onBlock(summary(0x0b, ANCHOR, 1));
    forkChoice.onTick(forkChoice.timeAtSlotMs(2));
    forkChoice.onAttestation(1, 0, root(0x0a), 0, ANCHOR, Uint32Array.from([0, 1, 2]), false);
    expect(forkChoice.getHead()).toBe(pendingNode(1));

    const large = 2n ** 60n;
    const data = (slot: bigint, sourceEpoch: bigint, targetEpoch: bigint) => ({
      beaconBlockRoot: root(0x0a),
      index: large,
      slot,
      source: {epoch: sourceEpoch, root: ANCHOR},
      target: {epoch: targetEpoch, root: ANCHOR},
    });
    // Surround vote whose epochs differ by one, so a rounded conversion would not be slashable
    forkChoice.onAttesterSlashing(
      data(large, large, large + 3n),
      Uint32Array.from([0]),
      data(large, large + 1n, large + 2n),
      Uint32Array.from([0])
    );
    const maxU64 = 2n ** 64n - 1n;
    forkChoice.onAttesterSlashing(
      data(maxU64, 0n, maxU64),
      Uint32Array.from([1, 2]),
      {...data(maxU64, 0n, maxU64), beaconBlockRoot: root(0x0b)},
      Uint32Array.from([1, 2])
    );
    expect(forkChoice.equivocatingCount).toBe(3);
    expect(forkChoice.getHead()).toBe(pendingNode(2));

    expect(() =>
      forkChoice.onAttesterSlashing(
        data(2n ** 64n, 0n, 1n),
        Uint32Array.from([3]),
        data(2n ** 64n, 0n, 1n),
        Uint32Array.from([3])
      )
    ).toThrow("Overflow");

    const numberSlot = {...data(0n, 0n, 1n), slot: 1 as unknown as bigint};
    expect(() =>
      forkChoice.onAttesterSlashing(numberSlot, Uint32Array.from([3]), numberSlot, Uint32Array.from([3]))
    ).toThrow("BigIntExpected");
  });

  it("rejects a provider re-entering the store", () => {
    let reentry: unknown;
    const forkChoice: ForkChoice = createForkChoice({
      slotCommitteeMembers: () => {
        try {
          forkChoice.prune(ANCHOR);
        } catch (e) {
          reentry = e;
        }
        return new Uint32Array(0);
      },
    });
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    forkChoice.onBlock(summary(0x0a, ANCHOR, 1));
    forkChoice.onBlock(summary(0x0b, ANCHOR, 1));
    const data = {index: 0n, slot: 1n, source: anchorSlashingCheckpoint, target: anchorSlashingCheckpoint};
    forkChoice.onAttesterSlashing(
      {...data, beaconBlockRoot: root(0x0a)},
      Uint32Array.from([0]),
      {...data, beaconBlockRoot: root(0x0b)},
      Uint32Array.from([0])
    );
    forkChoice.getHead();

    forkChoice.isHeadWeak(1);
    expect(String(reentry)).toContain("ReentrantCall");
    expect(forkChoice.isHeadWeak(1)).toBe(true);
  });

  it("reports why the head is kept for a proposal", () => {
    const forkChoice = createForkChoice();
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    forkChoice.onBlock(summary(0x0a, ANCHOR, 1, {arrivalMsIntoSlot: 0}));
    forkChoice.onTick(forkChoice.timeAtSlotMs(2));
    expect(forkChoice.getProposerHead(forkChoice.getHead(), 2, 0)).toBe("head_timely");
  });

  it("prunes to the finalized block and reports where blocks moved", () => {
    const forkChoice = createForkChoice();
    expect(forkChoice.prune(ANCHOR)).toBeUndefined();
    expect(() => forkChoice.prune(root(0x77))).toThrow("UnknownBlock");

    forkChoice.onTick(forkChoice.timeAtSlotMs(SLOTS_PER_EPOCH));
    forkChoice.onBlock(summary(0x0a, ANCHOR, 1));
    const finalized = {epoch: 1, root: root(0x0b)};
    forkChoice.onBlock(summary(0x0b, ANCHOR, SLOTS_PER_EPOCH));
    forkChoice.onTick(forkChoice.timeAtSlotMs(SLOTS_PER_EPOCH + 1));
    forkChoice.onBlock(
      summary(0x0c, root(0x0b), SLOTS_PER_EPOCH + 1, {finalizedCheckpoint: finalized, justifiedCheckpoint: finalized})
    );
    expect(forkChoice.checkpoints().finalized).toEqual(finalized);
    expect(forkChoice.isFinalizedDescendant(1)).toBe(false);
    expect(forkChoice.isFinalizedDescendant(3)).toBe(true);

    const remap = forkChoice.prune(finalized.root);
    expect(Array.from(remap ?? [])).toEqual([NO_BLOCK, NO_BLOCK, 0, 1]);
    expect(forkChoice.blockCount).toBe(2);
    expect(forkChoice.blockIndex(root(0x0c))).toBe(1);
    expect(forkChoice.getHead()).toBe(pendingNode(1));
  });

  it("rejects what the store rejects", () => {
    const forkChoice = createForkChoice();
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    expect(() => forkChoice.onBlock(summary(0x0a, root(0x77), 1))).toThrow("UnknownParent");
    expect(() => forkChoice.onBlock(summary(0x0a, ANCHOR, 2))).toThrow("FutureBlock");
    expect(() => forkChoice.onBlock(summary(0x0a, ANCHOR, 1, {executionStatus: ExecutionStatus.Valid}))).toThrow(
      "ExecutionStatusMismatch"
    );
    expect(() => forkChoice.onAttestation(1, 0, root(0x55), 0, ANCHOR, Uint32Array.from([0]), false)).toThrow(
      "UnknownAttestationBlock"
    );
    expect(forkChoice.blockCount).toBe(1);
  });

  it("validates JavaScript-controlled arguments", () => {
    const forkChoice = createForkChoice();
    expect(() => forkChoice.parentNode(1)).toThrow("InvalidBlockIndex");
    expect(() =>
      forkChoice.onAttestation(
        0,
        0,
        ANCHOR,
        0,
        ANCHOR,
        Uint32Array.from([VALIDATOR_COUNT + MAX_PENDING_DEPOSITS_PER_EPOCH]),
        false
      )
    ).toThrow("ValidatorIndexOutOfRange");
    expect(() => forkChoice.getAncestor(3, 0)).toThrow("InvalidNodeId");
    expect(() => forkChoice.blockIndex(new Uint8Array(31))).toThrow("InvalidRootLength");
    expect(() => forkChoice.onBlock(summary(0x0a, new Uint8Array(4), 0))).toThrow("InvalidRootLength");
    expect(() => forkChoice.onExecutionPayload(ANCHOR, 9)).toThrow("InvalidExecutionStatus");
    expect(() => forkChoice.shouldBuildOnFull(pendingNode(0), 1)).toThrow("PendingHeadNode");
    expect(() => forkChoice.predictProposerHead(3, 0, 0)).toThrow("InvalidNodeId");
    expect(
      () =>
        new ForkChoice(new bindings.BeaconConfig(chainConfig, new Uint8Array(32)), 0, summary(1, root(0), 0), {
          justifiedBalances: () => new Uint16Array(0),
        } as unknown as StateProvider)
    ).toThrow("InvalidProvider");
  });

  it("predicts proposer head using queued weights without mutating the store", () => {
    const gloasChainConfig = {
      ...chainConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
    };
    const parentHash = root(0x33);
    const gloasSummary = (tag: number, parent: Uint8Array, slot: number, arrivalMsIntoSlot = 0): BlockSummary =>
      summary(tag, parent, slot, {
        arrivalMsIntoSlot,
        bidParentBlockHash: parentHash,
        executionStatus: ExecutionStatus.Syncing,
        payloadBlockHash: root(0x40 + tag),
      });
    const forkChoice = new ForkChoice(
      new bindings.BeaconConfig(gloasChainConfig, new Uint8Array(32)),
      0,
      gloasSummary(1, root(0), 0),
      {
        justifiedBalances: () => new Uint16Array(VALIDATOR_COUNT).fill(32),
        slotCommitteeMembers: () => new Uint32Array(0),
      }
    );
    const lateMs = gloasChainConfig.SLOT_DURATION_MS - 1;
    forkChoice.onTick(forkChoice.timeAtSlotMs(1));
    const parentBlock = forkChoice.onBlock(gloasSummary(2, ANCHOR, 1, 0));
    forkChoice.onTick(forkChoice.timeAtSlotMs(2));
    const headBlock = forkChoice.onBlock(gloasSummary(3, root(2), 2, lateMs));

    const headNode = headBlock * 3 + PayloadStatus.Empty;
    const parentNode = parentBlock * 3 + PayloadStatus.Empty;

    // Gloas: no parent votes yet -> parent_not_strong.
    expect(forkChoice.predictProposerHead(headNode, 2, lateMs)).toBe("parent_not_strong");

    // 4 validators attest to parent at slot 1 (applied) -> parent is > 160%, head is weak -> predicts reorg.
    forkChoice.onAttestation(1, 0, root(2), 0, ANCHOR, Uint32Array.from([0, 1, 2, 3]), false);
    expect(forkChoice.predictProposerHead(headNode, 2, lateMs)).toBe(parentNode);

    // Validators queue votes for head at slot 2 -> head is >= 20% -> flips to head_not_weak without draining queue.
    forkChoice.onAttestation(2, 0, root(3), 0, ANCHOR, Uint32Array.from([4, 5]), false);
    const queuedBefore = forkChoice.queuedVoteCount;
    expect(forkChoice.predictProposerHead(headNode, 2, lateMs)).toBe("head_not_weak");
    expect(forkChoice.queuedVoteCount).toBe(queuedBefore);
    expect(forkChoice.currentSlot).toBe(2);
  });

  describe("fast confirmation", () => {
    function balanceSource(): BalanceSource {
      const increments = new Uint16Array(VALIDATOR_COUNT).fill(32);
      return {
        activeIndices: Uint32Array.from({length: VALIDATOR_COUNT}, (_, i) => i),
        effectiveBalanceIncrements: increments,
        zeroInactiveIncrements: increments,
      };
    }

    it("is off unless the provider supplies balance sources", () => {
      const forkChoice = createForkChoice();
      expect(() => forkChoice.onFastConfirmation()).toThrow("FastConfirmationDisabled");
      expect(() => forkChoice.confirmedRoot).toThrow("FastConfirmationDisabled");
      expect(() => forkChoice.resetConfirmedRoot()).toThrow("FastConfirmationDisabled");
    });

    it("confirms a block every validator voted for", () => {
      const checkpoints: {epoch: number; root: Uint8Array}[] = [];
      const forkChoice = createForkChoice({
        checkpointBalanceSource: (epoch, checkpointRoot) => {
          checkpoints.push({epoch, root: checkpointRoot.slice()});
          return balanceSource();
        },
        pulledUpBalanceSource: () => balanceSource(),
      });
      expect(forkChoice.confirmedRoot).toEqual(ANCHOR);
      expect(forkChoice.fastConfirmationStore().currentEpochObservedJustifiedCheckpoint).toEqual(anchorCheckpoint);

      forkChoice.onTick(forkChoice.timeAtSlotMs(1));
      forkChoice.onBlock(summary(2, ANCHOR, 1));
      const everyone = Uint32Array.from({length: VALIDATOR_COUNT}, (_, i) => i);
      forkChoice.onAttestation(1, 0, root(2), 0, ANCHOR, everyone, false);
      forkChoice.onTick(forkChoice.timeAtSlotMs(2));
      forkChoice.onFastConfirmation();

      const store = forkChoice.fastConfirmationStore();
      expect(store.currentSlotHead).toEqual(root(2));
      expect(store.previousSlotHead).toEqual(ANCHOR);
      expect(forkChoice.confirmedRoot).toEqual(root(2));
      expect(checkpoints).toEqual([anchorCheckpoint]);
    });

    it("restarts from the finalized root after a reset", () => {
      const forkChoice = createForkChoice({
        checkpointBalanceSource: () => balanceSource(),
        pulledUpBalanceSource: () => balanceSource(),
      });
      forkChoice.onTick(forkChoice.timeAtSlotMs(1));
      forkChoice.onBlock(summary(2, ANCHOR, 1));
      const everyone = Uint32Array.from({length: VALIDATOR_COUNT}, (_, i) => i);
      forkChoice.onAttestation(1, 0, root(2), 0, ANCHOR, everyone, false);
      forkChoice.onTick(forkChoice.timeAtSlotMs(2));
      forkChoice.onFastConfirmation();
      const observed = forkChoice.fastConfirmationStore();
      expect(forkChoice.confirmedRoot).toEqual(root(2));

      forkChoice.resetConfirmedRoot();
      expect(forkChoice.confirmedRoot).toEqual(ANCHOR);
      expect(forkChoice.fastConfirmationStore()).toEqual({...observed, confirmedRoot: ANCHOR});
    });

    it("rejects a getter on a balance source re-entering the store", () => {
      const reentries: unknown[] = [];
      let forkChoice: ForkChoice | undefined;
      const source = (): BalanceSource => ({
        ...balanceSource(),
        get activeIndices() {
          try {
            forkChoice?.checkpoints();
          } catch (e) {
            reentries.push(e);
          }
          return Uint32Array.from({length: VALIDATOR_COUNT}, (_, i) => i);
        },
      });
      forkChoice = createForkChoice({checkpointBalanceSource: source, pulledUpBalanceSource: source});
      forkChoice.onTick(forkChoice.timeAtSlotMs(1));
      forkChoice.onBlock(summary(2, ANCHOR, 1));
      forkChoice.onTick(forkChoice.timeAtSlotMs(2));
      forkChoice.onFastConfirmation();
      expect(reentries.length).toBeGreaterThan(0);
      expect(reentries.map(String).every((e) => e.includes("ReentrantCall"))).toBe(true);
    });

    it("rejects a balance source with an active index past the validators", () => {
      const forkChoice = createForkChoice({
        checkpointBalanceSource: () => ({...balanceSource(), activeIndices: Uint32Array.from([VALIDATOR_COUNT])}),
        pulledUpBalanceSource: () => balanceSource(),
      });
      forkChoice.onTick(forkChoice.timeAtSlotMs(1));
      forkChoice.onBlock(summary(2, ANCHOR, 1));
      forkChoice.onTick(forkChoice.timeAtSlotMs(2));
      expect(() => forkChoice.onFastConfirmation()).toThrow("InvalidActiveIndex");
    });
  });
});
