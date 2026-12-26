import {describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {
  AncestorStatus,
  ForkChoiceError,
  ForkChoiceErrorCode,
  NotReorgedReason,
  PayloadStatus,
  ProposerHeadPredictionResult,
  ProtoBlock,
} from "@lodestar/fork-choice";
import {IBeaconStateView} from "@lodestar/state-transition";
import {BeaconChain} from "../../../src/chain/chain.js";
import {ChainEventEmitter} from "../../../src/chain/emitter.js";
import {ForkchoiceCaller} from "../../../src/chain/forkChoice/index.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";
import {generateProtoBlock} from "../../utils/typeGenerator.js";

describe("chain / processHeadChange", () => {
  const aRoot = `0x${"aa".repeat(32)}`;
  const bRoot = `0x${"bb".repeat(32)}`;
  const headA = generateProtoBlock({slot: 1, blockRoot: aRoot, payloadStatus: PayloadStatus.EMPTY});
  const headAFull = {...headA, payloadStatus: PayloadStatus.FULL};
  const headB = generateProtoBlock({slot: 2, blockRoot: bRoot, payloadStatus: PayloadStatus.EMPTY});

  function setup(cachedHeads: ProtoBlock[] = [], ancestorStatus = AncestorStatus.CommonAncestor) {
    const emitter = new ChainEventEmitter();
    const events: string[] = [];
    emitter.on(routes.events.EventType.head, ({block}) => events.push(`head ${block}`));
    emitter.on(routes.events.EventType.headV2, ({data}) => events.push(`head_v2 ${data.block} ${data.payloadStatus}`));
    emitter.on(routes.events.EventType.chainReorg, ({newHeadBlock}) => events.push(`chain_reorg ${newHeadBlock}`));
    const updateHeadState = vi.fn();
    const getDependentRoot = vi.fn().mockReturnValue(aRoot);
    const getHead = vi.fn();
    for (const head of cachedHeads) getHead.mockReturnValueOnce(head);
    const chain: BeaconChain = Object.assign(Object.create(BeaconChain.prototype), {
      config: {getForkName: () => "gloas"},
      clock: {secFromSlot: () => 0},
      emitter,
      logger: getMockedLogger(),
      metrics: null,
      forkChoice: {
        getHead,
        updateAndGetHead: () => ({head: cachedHeads.at(-1)}),
        getDependentRoot,
        getCommonAncestorDepth: (prev: ProtoBlock, next: ProtoBlock) =>
          prev.blockRoot === next.blockRoot || ancestorStatus === AncestorStatus.Descendant
            ? {code: AncestorStatus.Descendant}
            : {code: AncestorStatus.CommonAncestor, depth: 1},
      },
      regen: {updateHeadState},
      onNewHead: vi.fn(),
    });
    return {chain, events, updateHeadState, getDependentRoot, getHead};
  }

  it("does nothing when the head is unchanged", () => {
    const {chain, events, updateHeadState} = setup();
    chain.processHeadChange(headA, {...headA});
    expect(events).toEqual([]);
    expect(updateHeadState).not.toHaveBeenCalled();
  });

  it("emits head events then applies bookkeeping on a block root change", () => {
    const {chain, events, updateHeadState} = setup();
    const headState = {} as IBeaconStateView;
    chain.processHeadChange(headA, headB, headState);
    expect(events).toEqual([`head ${bRoot}`, `head_v2 ${bRoot} empty`, `chain_reorg ${bRoot}`]);
    expect(updateHeadState).toHaveBeenCalledExactlyOnceWith(headB, headState);
  });

  it("only emits head_v2 on a payload status change of the same block", () => {
    const {chain, events, updateHeadState} = setup();
    chain.processHeadChange(headA, headAFull);
    expect(events).toEqual([`head_v2 ${aRoot} full`]);
    expect(updateHeadState).not.toHaveBeenCalled();
  });

  it("recomputeForkChoiceHead only emits head_v2 on a payload status change after execution invalidation", () => {
    const {chain, events, updateHeadState} = setup([headAFull, headA]);
    chain.recomputeForkChoiceHead(ForkchoiceCaller.executionInvalid);
    expect(events).toEqual([`head_v2 ${aRoot} empty`]);
    expect(updateHeadState).not.toHaveBeenCalled();
  });

  it("still applies bookkeeping when head events fail", () => {
    const {chain, events, updateHeadState, getDependentRoot} = setup();
    getDependentRoot.mockImplementation(() => {
      throw Error("No block for root");
    });
    chain.processHeadChange(headA, headB);
    expect(events).toEqual([`chain_reorg ${bRoot}`]);
    expect(updateHeadState).toHaveBeenCalledOnce();
  });

  it("logs and does not throw when bookkeeping fails", () => {
    const {chain, events, updateHeadState} = setup();
    const error = Error("regen failed");
    updateHeadState.mockImplementation(() => {
      throw error;
    });
    expect(() => chain.processHeadChange(headA, headB)).not.toThrow();
    expect(events).toEqual([`head ${bRoot}`, `head_v2 ${bRoot} empty`]);
    expect(vi.mocked(chain.logger.error)).toHaveBeenCalledExactlyOnceWith(
      "Error processing head change",
      {slot: headB.slot, root: bRoot},
      error
    );
  });

  it("applies bookkeeping without chain_reorg when the new head descends from the old one", () => {
    const {chain, events, updateHeadState} = setup([], AncestorStatus.Descendant);
    chain.processHeadChange(headA, headB);
    expect(events).toEqual([`head ${bRoot}`, `head_v2 ${bRoot} empty`]);
    expect(updateHeadState).toHaveBeenCalledExactlyOnceWith(headB, undefined);
  });

  it("recomputeForkChoiceHead processes a root change once with the candidate head state", () => {
    const {chain, events, updateHeadState} = setup([headA, headB]);
    const headState = {} as IBeaconStateView;
    expect(chain.recomputeForkChoiceHead(ForkchoiceCaller.importBlock, headState)).toBe(headB);
    expect(events).toEqual([`head ${bRoot}`, `head_v2 ${bRoot} empty`, `chain_reorg ${bRoot}`]);
    expect(updateHeadState).toHaveBeenCalledExactlyOnceWith(headB, headState);
  });

  it("recomputeForkChoiceHead does not process a head change when fork choice throws", () => {
    const {chain, events, updateHeadState, getHead} = setup([headA]);
    getHead.mockReturnValue(headB);
    const error = Error("findHead failed");
    Object.assign(chain.forkChoice, {
      updateAndGetHead: () => {
        throw error;
      },
    });
    expect(() => chain.recomputeForkChoiceHead(ForkchoiceCaller.importBlock)).toThrow(error);
    expect(events).toEqual([]);
    expect(updateHeadState).not.toHaveBeenCalled();
  });

  describe("onClockSlot", () => {
    function setupClock(cachedHeads: ProtoBlock[], updateTime: () => void = () => {}) {
      const ctx = setup(cachedHeads);
      const prunable = {prune: vi.fn(), onSlot: vi.fn()};
      const processShutdownCallback = vi.fn();
      Object.assign(ctx.chain, {
        opts: {},
        processShutdownCallback,
        blockProductionCache: new Map(),
        attestationPool: prunable,
        aggregatedAttestationPool: prunable,
        proposerTracker: prunable,
        singleAttestationPool: prunable,
        syncCommitteeMessagePool: prunable,
        seenSyncCommitteeMessages: prunable,
        payloadAttestationPool: prunable,
        executionPayloadBidPool: prunable,
        seenExecutionPayloadBids: prunable,
        proposerPreferencesPool: prunable,
        seenAttestationDatas: prunable,
        reprocessController: prunable,
      });
      Object.assign(ctx.chain.forkChoice, {updateTime});
      const onClockSlot = (slot: number): void =>
        (ctx.chain as unknown as {onClockSlot(slot: number): void}).onClockSlot(slot);
      return {...ctx, onClockSlot, processShutdownCallback, prunable};
    }

    it("processes a head change caused by updateTime", () => {
      const {events, updateHeadState, onClockSlot, prunable} = setupClock([headA, headB]);
      onClockSlot(3);
      expect(events).toEqual([`head ${bRoot}`, `head_v2 ${bRoot} empty`, `chain_reorg ${bRoot}`]);
      expect(updateHeadState).toHaveBeenCalledExactlyOnceWith(headB, undefined);
      expect(prunable.prune).toHaveBeenCalled();
    });

    it("does nothing when updateTime keeps the head", () => {
      const {events, updateHeadState, onClockSlot} = setupClock([headA, headA]);
      onClockSlot(3);
      expect(events).toEqual([]);
      expect(updateHeadState).not.toHaveBeenCalled();
    });

    it("shuts down on an invalid justified checkpoint without processing a head change", () => {
      const error = new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_JUSTIFIED_EXECUTION_STATUS,
        epoch: 1,
        root: aRoot,
      });
      const {events, updateHeadState, onClockSlot, processShutdownCallback, prunable} = setupClock(
        [headA, headB],
        () => {
          throw error;
        }
      );
      onClockSlot(3);
      expect(processShutdownCallback).toHaveBeenCalledExactlyOnceWith(error);
      expect(events).toEqual([]);
      expect(updateHeadState).not.toHaveBeenCalled();
      expect(prunable.prune).not.toHaveBeenCalled();
    });
  });

  describe("getProposerHead", () => {
    function setupProposer(cachedHeads: ProtoBlock[], updateAndGetHead: () => unknown) {
      const ctx = setup(cachedHeads);
      Object.assign(ctx.chain, {clock: {secFromSlot: () => 0, msFromSlot: () => 0}});
      Object.assign(ctx.chain.forkChoice, {updateAndGetHead});
      return ctx;
    }

    function setupProposerWithMetrics(cachedHeads: ProtoBlock[], updateAndGetHead: () => unknown) {
      const ctx = setupProposer(cachedHeads, updateAndGetHead);
      const notReorgedReasonInc = vi.fn();
      const proposerHeadPredictionInc = vi.fn();
      Object.assign(ctx.chain, {
        metrics: {
          forkChoice: {
            requests: {inc: vi.fn()},
            findHead: {startTimer: () => vi.fn()},
            errors: {inc: vi.fn()},
            notReorgedReason: {inc: notReorgedReasonInc},
            proposerHeadPrediction: {inc: proposerHeadPredictionInc},
          },
        },
      });
      return {...ctx, notReorgedReasonInc, proposerHeadPredictionInc};
    }

    it("processes the canonical head change and returns the proposal parent", () => {
      const {chain, events, updateHeadState} = setupProposer([headA, headB], () => ({
        head: headA,
        isHeadTimely: false,
      }));
      expect(chain.getProposerHead(3)).toBe(headA);
      expect(events).toEqual([`head ${bRoot}`, `head_v2 ${bRoot} empty`, `chain_reorg ${bRoot}`]);
      expect(updateHeadState).toHaveBeenCalledExactlyOnceWith(headB, undefined);
    });

    it("records notReorgedReason when a late head is not reorged", () => {
      const {chain, notReorgedReasonInc} = setupProposerWithMetrics([headB, headB], () => ({
        head: headB,
        isHeadTimely: false,
        notReorgedReason: NotReorgedReason.HeadBlockNotWeak,
      }));
      expect(chain.getProposerHead(3)).toBe(headB);
      expect(notReorgedReasonInc).toHaveBeenCalledExactlyOnceWith({reason: NotReorgedReason.HeadBlockNotWeak});
    });

    it("records notReorgedReason when a timely head is not reorged", () => {
      const {chain, notReorgedReasonInc} = setupProposerWithMetrics([headB, headB], () => ({
        head: headB,
        isHeadTimely: true,
        notReorgedReason: NotReorgedReason.HeadBlockIsTimely,
      }));
      expect(chain.getProposerHead(3)).toBe(headB);
      expect(notReorgedReasonInc).toHaveBeenCalledExactlyOnceWith({reason: NotReorgedReason.HeadBlockIsTimely});
    });

    it("does not record notReorgedReason when the head is reorged", () => {
      const {chain, notReorgedReasonInc} = setupProposerWithMetrics([headB, headB], () => ({
        head: headA,
        isHeadTimely: false,
      }));
      expect(chain.getProposerHead(3)).toBe(headA);
      expect(notReorgedReasonInc).not.toHaveBeenCalled();
    });

    it("does nothing when the canonical head is unchanged even if the proposal parent differs", () => {
      const {chain, events, updateHeadState} = setupProposer([headB, headB], () => ({
        head: headA,
        isHeadTimely: false,
      }));
      expect(chain.getProposerHead(3)).toBe(headA);
      expect(events).toEqual([]);
      expect(updateHeadState).not.toHaveBeenCalled();
    });

    it("processes the head change and rethrows the original error when selection throws", () => {
      const error = Error("proposer head failed");
      const {chain, events, updateHeadState} = setupProposer([headA, headB], () => {
        throw error;
      });
      expect(() => chain.getProposerHead(3)).toThrow(error);
      expect(events).toEqual([`head ${bRoot}`, `head_v2 ${bRoot} empty`, `chain_reorg ${bRoot}`]);
      expect(updateHeadState).toHaveBeenCalledExactlyOnceWith(headB, undefined);
    });

    it("rethrows the original selection error when processing the head change also fails", () => {
      const error = Error("proposer head failed");
      const {chain, updateHeadState} = setupProposer([headA, headB], () => {
        throw error;
      });
      updateHeadState.mockImplementation(() => {
        throw Error("regen failed");
      });
      expect(() => chain.getProposerHead(3)).toThrow(error);
    });
  });

  describe("predictProposerHead and prediction metrics", () => {
    const cRoot = `0x${"cc".repeat(32)}`;
    const headC = generateProtoBlock({slot: 2, blockRoot: cRoot, payloadStatus: PayloadStatus.EMPTY});

    function setupPrediction(initialHead: ProtoBlock, predictedHead: ProtoBlock) {
      let currentHead = initialHead;
      const updateAndGetHead = vi.fn().mockImplementation((opt: {mode: string}) => {
        if (opt.mode === "getPredictedProposerHead") {
          return {head: predictedHead};
        }
        return {head: currentHead};
      });
      const isProposerEquivocation = vi.fn().mockReturnValue(false);
      const ctx = setup([]);
      const proposerHeadPredictionInc = vi.fn();
      Object.assign(ctx.chain, {
        clock: {currentSlot: 2, secFromSlot: () => 0, msFromSlot: () => 8000},
        preparedProposerHead: null,
        epochBoundaryPrediction: null,
        lastRecordedPredictionSlot: null,
        metrics: {
          headSlot: {set: vi.fn()},
          forkChoice: {
            requests: {inc: vi.fn()},
            findHead: {startTimer: () => vi.fn()},
            errors: {inc: vi.fn()},
            changedHead: {inc: vi.fn()},
            reorg: {inc: vi.fn()},
            reorgDistance: {observe: vi.fn()},
            notReorgedReason: {inc: vi.fn()},
            proposerHeadPrediction: {inc: proposerHeadPredictionInc},
          },
        },
      });
      ctx.getHead.mockImplementation(() => currentHead);
      Object.assign(ctx.chain.forkChoice, {updateAndGetHead, isProposerEquivocation});
      return {
        ...ctx,
        updateAndGetHead,
        isProposerEquivocation,
        proposerHeadPredictionInc,
        setCurrentHead: (h: ProtoBlock) => {
          currentHead = h;
        },
      };
    }

    it("reuses cached prediction in O(1), refreshes on head or equivocation change, and keeps prepared prediction separate", () => {
      const {chain, updateAndGetHead, proposerHeadPredictionInc, setCurrentHead} = setupPrediction(headB, headB);
      expect(chain.predictProposerHead(3)).toBe(headB);
      expect(updateAndGetHead).toHaveBeenCalledTimes(1);

      // Matching (bidSlot, headRoot, isEquivocation=false) hits the cache without calling forkChoice again
      expect(chain.getPredictedEpochBoundaryProposerHeadRoot(3, headB.blockRoot, false)).toBe(headB.blockRoot);
      expect(updateAndGetHead).toHaveBeenCalledTimes(1);

      // Equivocation arriving without changing the canonical head invalidates the bid cache
      updateAndGetHead.mockReturnValue({head: headA});
      expect(chain.getPredictedEpochBoundaryProposerHeadRoot(3, headB.blockRoot, true)).toBe(headA.blockRoot);
      expect(updateAndGetHead).toHaveBeenCalledTimes(2);
      expect(chain.getPredictedEpochBoundaryProposerHeadRoot(3, headB.blockRoot, true)).toBe(headA.blockRoot);
      expect(updateAndGetHead).toHaveBeenCalledTimes(2);

      // Different headRoot triggers a single refresh and caches the new result
      setCurrentHead(headC);
      updateAndGetHead.mockReturnValue({head: headC});
      expect(chain.getPredictedEpochBoundaryProposerHeadRoot(3, headC.blockRoot, false)).toBe(headC.blockRoot);
      expect(updateAndGetHead).toHaveBeenCalledTimes(3);

      // Gossip fallback must NOT overwrite prepareNextSlot's preparedProposerHead for the accuracy metric
      setCurrentHead(headB);
      updateAndGetHead.mockReturnValue({head: headB});
      chain.getProposerHead(3);
      expect(proposerHeadPredictionInc).toHaveBeenCalledExactlyOnceWith({
        result: ProposerHeadPredictionResult.MatchHead,
      });
    });

    it.each([
      {
        name: "match_head",
        predicted: headB,
        finalCanonical: headB,
        actual: headB,
        expected: ProposerHeadPredictionResult.MatchHead,
      },
      {
        name: "match_reorg",
        predicted: headA,
        finalCanonical: headB,
        actual: headA,
        expected: ProposerHeadPredictionResult.MatchReorg,
      },
      {
        name: "match_reorg when predicted parent also became canonical head",
        predicted: headA,
        finalCanonical: headA,
        actual: headA,
        expected: ProposerHeadPredictionResult.MatchReorg,
      },
      {
        name: "false_positive_reorg",
        predicted: headA,
        finalCanonical: headB,
        actual: headB,
        expected: ProposerHeadPredictionResult.FalsePositiveReorg,
      },
      {
        name: "false_negative_reorg",
        predicted: headB,
        finalCanonical: headB,
        actual: headA,
        expected: ProposerHeadPredictionResult.FalseNegativeReorg,
      },
      {
        name: "head_changed",
        predicted: headB,
        finalCanonical: headC,
        actual: headC,
        expected: ProposerHeadPredictionResult.HeadChanged,
      },
    ])("records $name once per slot", ({predicted, finalCanonical, actual, expected}) => {
      const {chain, updateAndGetHead, proposerHeadPredictionInc, setCurrentHead} = setupPrediction(headB, predicted);
      chain.predictProposerHead(3);

      setCurrentHead(finalCanonical);
      updateAndGetHead.mockReturnValue({head: actual});
      chain.getProposerHead(3);
      // Second call in the same slot must not double-count
      chain.getProposerHead(3);

      expect(proposerHeadPredictionInc).toHaveBeenCalledExactlyOnceWith({result: expected});
    });
  });
});
