import {describe, expect, it, vi} from "vitest";
import {PayloadStatus, ProtoBlock} from "@lodestar/fork-choice";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot} from "@lodestar/types";
import {defer} from "@lodestar/utils";
import {BeaconChain} from "../../../src/chain/chain.js";
import {getMockedLogger} from "../../mocks/loggerMock.js";

describe("BeaconChain onClockSlot fast confirmation", () => {
  const epochStartSlot = 2 * SLOTS_PER_EPOCH;
  const rootA = `0x${"aa".repeat(32)}`;
  const rootB = `0x${"bb".repeat(32)}`;

  function makeState(epoch: Epoch): IBeaconStateView {
    return {epoch} as IBeaconStateView;
  }

  function makeChain(opts: {time: Slot; headStateEpoch: Epoch}) {
    let time = opts.time;
    let head = {blockRoot: rootA, payloadStatus: PayloadStatus.FULL} as ProtoBlock;
    const statesByRoot = new Map<RootHex, IBeaconStateView>([[rootA, makeState(opts.headStateEpoch)]]);
    const runs: {slot: Slot; state: IBeaconStateView}[] = [];
    const prune = {prune: vi.fn()};
    const skippedSlots = {inc: vi.fn()};
    const getHeadStateAtEpoch = vi.fn<() => Promise<IBeaconStateView>>();

    const chain: BeaconChain = Object.assign(Object.create(BeaconChain.prototype), {
      logger: getMockedLogger(),
      metrics: {
        clockSlot: {set: vi.fn()},
        blockProductionCacheSize: {set: vi.fn()},
        fastConfirmation: {skippedSlots},
      },
      opts: {},
      fastConfirmationSlot: null,
      blockProductionCache: new Set(),
      forkChoice: {
        getTime: () => time,
        getHead: () => head,
        updateTime: (slot: Slot) => {
          time = Math.max(time, slot);
        },
        isFastConfirmationActive: () => true,
        runFastConfirmation: (state: IBeaconStateView) => runs.push({slot: time, state}),
      },
      getHeadState: () => statesByRoot.get(head.blockRoot),
      getHeadStateAtEpoch,
      emitHeadEvents: vi.fn(),
      attestationPool: prune,
      aggregatedAttestationPool: prune,
      proposerTracker: prune,
      singleAttestationPool: prune,
      syncCommitteeMessagePool: prune,
      seenSyncCommitteeMessages: prune,
      payloadAttestationPool: prune,
      executionPayloadBidPool: prune,
      seenExecutionPayloadBids: prune,
      proposerPreferencesPool: prune,
      inclusionListStore: prune,
      seenAttestationDatas: {onSlot: vi.fn()},
      reprocessController: {onSlot: vi.fn()},
    });

    return {
      chain,
      skippedSlots,
      runs,
      statesByRoot,
      getHeadStateAtEpoch,
      setHead: (blockRoot: RootHex, state: IBeaconStateView) => {
        statesByRoot.set(blockRoot, state);
        head = {blockRoot, payloadStatus: PayloadStatus.FULL} as ProtoBlock;
      },
    };
  }

  it("runs synchronously without regen when the head state is in the current epoch", async () => {
    const {chain, runs, statesByRoot, getHeadStateAtEpoch} = makeChain({time: epochStartSlot, headStateEpoch: 2});

    const done = chain.onClockSlot(epochStartSlot + 1);
    expect(runs).toEqual([{slot: epochStartSlot + 1, state: statesByRoot.get(rootA)}]);
    await done;
    expect(getHeadStateAtEpoch).not.toHaveBeenCalled();
  });

  it("pulls up the head state once at the epoch boundary and does not rerun on a repeated tick", async () => {
    const {chain, runs, getHeadStateAtEpoch} = makeChain({time: epochStartSlot - 1, headStateEpoch: 1});
    const pulledUpState = defer<IBeaconStateView>();
    getHeadStateAtEpoch.mockReturnValueOnce(pulledUpState.promise);

    const first = chain.onClockSlot(epochStartSlot);
    const repeated = chain.onClockSlot(epochStartSlot);
    const state = makeState(2);
    pulledUpState.resolve(state);
    await Promise.all([first, repeated]);

    expect(runs).toEqual([{slot: epochStartSlot, state}]);
    expect(getHeadStateAtEpoch).toHaveBeenCalledOnce();
  });

  it("runs when fork choice was already ticked to the slot by a proposer head computation", async () => {
    const {chain, runs, statesByRoot} = makeChain({time: epochStartSlot + 1, headStateEpoch: 2});

    await chain.onClockSlot(epochStartSlot + 1);

    expect(runs).toEqual([{slot: epochStartSlot + 1, state: statesByRoot.get(rootA)}]);
  });

  it("does not run or count a skipped slot for a pre-genesis tick", async () => {
    const {chain, runs, skippedSlots} = makeChain({time: 0, headStateEpoch: 0});

    await chain.onClockSlot(-2);

    expect(runs).toEqual([]);
    expect(skippedSlots.inc).not.toHaveBeenCalled();
  });

  it("uses the new head state when block 0 becomes head while pulling up", async () => {
    const {chain, runs, getHeadStateAtEpoch, setHead} = makeChain({time: epochStartSlot - 1, headStateEpoch: 1});
    const pulledUpState = defer<IBeaconStateView>();
    getHeadStateAtEpoch.mockReturnValueOnce(pulledUpState.promise);

    const done = chain.onClockSlot(epochStartSlot);
    const block0State = makeState(2);
    setHead(rootB, block0State);
    pulledUpState.resolve(makeState(2));
    await done;

    expect(runs).toEqual([{slot: epochStartSlot, state: block0State}]);
    expect(getHeadStateAtEpoch).toHaveBeenCalledOnce();
  });

  it("pulls up again when a previous epoch block becomes head while pulling up", async () => {
    const {chain, runs, getHeadStateAtEpoch, setHead} = makeChain({time: epochStartSlot - 1, headStateEpoch: 1});
    const pulledUpState = defer<IBeaconStateView>();
    const newHeadPulledUpState = makeState(2);
    getHeadStateAtEpoch.mockReturnValueOnce(pulledUpState.promise).mockResolvedValueOnce(newHeadPulledUpState);

    const done = chain.onClockSlot(epochStartSlot);
    setHead(rootB, makeState(1));
    pulledUpState.resolve(makeState(2));
    await done;

    expect(runs).toEqual([{slot: epochStartSlot, state: newHeadPulledUpState}]);
    expect(getHeadStateAtEpoch).toHaveBeenCalledTimes(2);
  });

  it("runs only the latest slot when a later tick advances fork choice while pulling up", async () => {
    const {chain, runs, skippedSlots, getHeadStateAtEpoch} = makeChain({time: epochStartSlot - 1, headStateEpoch: 1});
    const pulledUpState = defer<IBeaconStateView>();
    getHeadStateAtEpoch.mockReturnValue(pulledUpState.promise);

    // Clock.onNextSlot emits missed slots in a synchronous loop
    const epochStart = chain.onClockSlot(epochStartSlot);
    const nextSlot = chain.onClockSlot(epochStartSlot + 1);
    const state = makeState(2);
    pulledUpState.resolve(state);
    await Promise.all([epochStart, nextSlot]);

    expect(runs).toEqual([{slot: epochStartSlot + 1, state}]);
    expect(skippedSlots.inc).toHaveBeenCalledOnce();
  });

  it("runs with the previous epoch head state when the pull-up fails", async () => {
    const {chain, runs, statesByRoot, getHeadStateAtEpoch} = makeChain({time: epochStartSlot - 1, headStateEpoch: 1});
    getHeadStateAtEpoch.mockRejectedValueOnce(new Error("regen failed"));

    await chain.onClockSlot(epochStartSlot);

    expect(runs).toEqual([{slot: epochStartSlot, state: statesByRoot.get(rootA)}]);
  });
});
