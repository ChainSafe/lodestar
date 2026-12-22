import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {computeCommitteePubkeys, releaseCommitteePubkeys} from "@lodestar/native/committee-pubkeys";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName} from "@lodestar/params";
import {BeaconStateView, EpochShuffling, IBeaconStateView} from "@lodestar/state-transition";
import {generateTestCachedBeaconStateOnlyValidators} from "@lodestar/state-transition/test-utils";
import {RootHex} from "@lodestar/types";
import {ShufflingCache, ShufflingPromiseCancelReason} from "../../../src/chain/shufflingCache.js";

vi.mock("@lodestar/native/committee-pubkeys", {spy: true});

describe("ShufflingCache", () => {
  const vc = 64;
  const stateSlot = 100;
  const state = generateTestCachedBeaconStateOnlyValidators({vc, slot: stateSlot});
  const currentEpoch = state.epochCtx.epoch;
  const currentDecisionRoot = state.epochCtx.currentDecisionRoot;
  const config = {IZAR_FORK_EPOCH: Infinity};
  let shufflingCache: ShufflingCache;

  function shufflingAtEpoch(epoch: number): EpochShuffling {
    return {...state.epochCtx.currentShuffling, epoch};
  }

  beforeEach(() => {
    shufflingCache = new ShufflingCache(config, null, null, {maxShufflingCacheEpochs: 1}, [
      {
        shuffling: state.epochCtx.currentShuffling,
        decisionRoot: currentDecisionRoot,
      },
    ]);
  });

  it("should get shuffling from cache", async () => {
    expect(await shufflingCache.get(currentEpoch, currentDecisionRoot)).toEqual(state.epochCtx.currentShuffling);
  });

  it("processState should not materialize already cached shufflings", () => {
    const stateView = new BeaconStateView(state);
    shufflingCache = new ShufflingCache(config, null, null, {maxShufflingCacheEpochs: 4}, [
      {
        shuffling: state.epochCtx.previousShuffling,
        decisionRoot: state.epochCtx.previousDecisionRoot,
      },
      {
        shuffling: state.epochCtx.currentShuffling,
        decisionRoot: state.epochCtx.currentDecisionRoot,
      },
      {
        shuffling: state.epochCtx.nextShuffling,
        decisionRoot: state.epochCtx.nextDecisionRoot,
      },
    ]);

    const previousSpy = vi.spyOn(stateView, "getPreviousShuffling");
    const currentSpy = vi.spyOn(stateView, "getCurrentShuffling");
    const nextSpy = vi.spyOn(stateView, "getNextShuffling");

    shufflingCache.processState(stateView);

    expect(previousSpy).not.toHaveBeenCalled();
    expect(currentSpy).not.toHaveBeenCalled();
    expect(nextSpy).not.toHaveBeenCalled();
  });

  describe("Izar upgrade epoch", () => {
    const izarForkEpoch = currentEpoch + 1;
    const izarConfig = {IZAR_FORK_EPOCH: izarForkEpoch};
    const lastBlockBeforePreviousEpoch = "0xb0";
    const lastBlockBeforeUpgrade = "0xb1";

    function getShuffling(epoch: number, activeIndices: number[]): EpochShuffling {
      return {...shufflingAtEpoch(epoch), activeIndices: new Uint32Array(activeIndices)};
    }

    function getStateView(
      epoch: number,
      roots: [RootHex, RootHex, RootHex],
      shufflings: [EpochShuffling, EpochShuffling, EpochShuffling]
    ): IBeaconStateView {
      const isPostIzar = epoch >= izarForkEpoch;
      return {
        epoch,
        forkName: isPostIzar ? ForkName.izar : ForkName.heze,
        fork: {
          previousVersion: new Uint8Array(4),
          currentVersion: new Uint8Array(4),
          epoch: isPostIzar ? izarForkEpoch : 0,
        },
        previousDecisionRoot: roots[0],
        currentDecisionRoot: roots[1],
        nextDecisionRoot: roots[2],
        getPreviousShuffling: () => shufflings[0],
        getCurrentShuffling: () => shufflings[1],
        getNextShuffling: () => shufflings[2],
      } as Partial<IBeaconStateView> as IBeaconStateView;
    }

    // Shufflings of the state before the upgrade epoch, its next one is drawn from its own active validators
    const preForkShufflings: [EpochShuffling, EpochShuffling, EpochShuffling] = [
      getShuffling(izarForkEpoch - 2, [0]),
      getShuffling(izarForkEpoch - 1, [0]),
      getShuffling(izarForkEpoch, [0, 1, 2, 3]),
    ];
    const preForkState = getStateView(
      izarForkEpoch - 1,
      ["0x00", "0x01", lastBlockBeforePreviousEpoch],
      preForkShufflings
    );
    const upgradedShuffling = getShuffling(izarForkEpoch, [1, 2]);

    beforeEach(() => {
      shufflingCache = new ShufflingCache(izarConfig, null, null, {maxShufflingCacheEpochs: 4});
      // The native cache holds a few entries only, these tests drop their caches without releasing them
      vi.mocked(computeCommitteePubkeys).mockRejectedValue(new Error("not computed"));
    });

    afterEach(() => {
      vi.mocked(computeCommitteePubkeys).mockReset();
    });

    it("should not cache the next shuffling of the state before the upgrade epoch", () => {
      const nextSpy = vi.spyOn(preForkState, "getNextShuffling");

      shufflingCache.processState(preForkState);

      expect(shufflingCache.getSync(izarForkEpoch - 2, "0x00")).toBe(preForkShufflings[0]);
      expect(shufflingCache.getSync(izarForkEpoch - 1, "0x01")).toBe(preForkShufflings[1]);
      expect(shufflingCache.has(izarForkEpoch, lastBlockBeforePreviousEpoch)).toBe(false);
      expect(nextSpy).not.toHaveBeenCalled();
    });

    it("should not serve the pre-fork shuffling to a head without blocks in the epoch before the upgrade", () => {
      shufflingCache.processState(preForkState);
      shufflingCache.processState(
        getStateView(
          izarForkEpoch,
          ["0x01", lastBlockBeforeUpgrade, lastBlockBeforeUpgrade],
          [preForkShufflings[1], upgradedShuffling, getShuffling(izarForkEpoch + 1, [1, 2])]
        )
      );

      expect(shufflingCache.getSync(izarForkEpoch, lastBlockBeforeUpgrade)).toBe(upgradedShuffling);
      // A head at that block has no block in the epoch before the upgrade, so it decides its upgraded shuffling
      expect(shufflingCache.getSync(izarForkEpoch, lastBlockBeforePreviousEpoch)).toBeNull();
    });

    it("should cache the upgraded shuffling of a chain without blocks in the epoch before the upgrade", () => {
      shufflingCache.processState(preForkState);
      shufflingCache.processState(
        getStateView(
          izarForkEpoch,
          ["0x01", lastBlockBeforePreviousEpoch, lastBlockBeforePreviousEpoch],
          [preForkShufflings[1], upgradedShuffling, getShuffling(izarForkEpoch + 1, [1, 2])]
        )
      );

      expect(shufflingCache.getSync(izarForkEpoch, lastBlockBeforePreviousEpoch)).toBe(upgradedShuffling);
    });

    it("should cache the upgraded shuffling of a chain without blocks in the epoch before the upgrade from a later state", () => {
      shufflingCache.processState(preForkState);
      shufflingCache.processState(
        getStateView(
          izarForkEpoch + 1,
          [lastBlockBeforePreviousEpoch, lastBlockBeforePreviousEpoch, "0xb2"],
          [upgradedShuffling, getShuffling(izarForkEpoch + 1, [1, 2]), getShuffling(izarForkEpoch + 2, [1, 2])]
        )
      );

      expect(shufflingCache.getSync(izarForkEpoch, lastBlockBeforePreviousEpoch)).toBe(upgradedShuffling);
    });
  });

  it("should bound by maxSize(=1)", async () => {
    expect(await shufflingCache.get(currentEpoch, currentDecisionRoot)).toEqual(state.epochCtx.currentShuffling);
    // insert promises at the same epoch does not prune the cache
    shufflingCache.insertPromise(currentEpoch, "0x00");
    expect(await shufflingCache.get(currentEpoch, currentDecisionRoot)).toEqual(state.epochCtx.currentShuffling);
    // insert shuffling at an older epoch prunes itself
    shufflingCache["set"](state.epochCtx.previousShuffling, state.epochCtx.previousDecisionRoot);
    expect(await shufflingCache.get(currentEpoch, currentDecisionRoot)).toEqual(state.epochCtx.currentShuffling);
    expect(await shufflingCache.get(currentEpoch - 1, state.epochCtx.previousDecisionRoot)).toBeNull();
    // insert shuffling at a newer epoch prunes the current epoch
    shufflingCache["set"](shufflingAtEpoch(currentEpoch + 1), "0x01");
    expect(await shufflingCache.get(currentEpoch, currentDecisionRoot)).toBeNull();
  });

  it("should not compute committee pubkeys for a shuffling pruned during insertion", () => {
    const compute = vi.mocked(computeCommitteePubkeys);
    compute.mockClear();
    const shuffling = shufflingAtEpoch(currentEpoch - 1);

    shufflingCache["set"](shuffling, currentDecisionRoot);
    shufflingCache["set"](shuffling, currentDecisionRoot);

    expect(shufflingCache.has(shuffling.epoch, currentDecisionRoot)).toBe(false);
    expect(compute).not.toHaveBeenCalled();
  });

  it("should compute committee pubkeys of a cached shuffling and release them when it is pruned", async () => {
    pubkeyCache.syncPubkeys(state.validators.getAllReadonlyValues());
    shufflingCache = new ShufflingCache(config, null, null, {maxShufflingCacheEpochs: 1});
    const shuffling = shufflingAtEpoch(currentEpoch);
    shufflingCache["set"](shuffling, currentDecisionRoot);
    await vi.waitFor(() => expect(shuffling.committeePubkeysId).toBeDefined());
    const id = shuffling.committeePubkeysId as number;

    shufflingCache["set"](shufflingAtEpoch(currentEpoch + 1), currentDecisionRoot);
    expect(shuffling.committeePubkeysId).toBeUndefined();
    expect(releaseCommitteePubkeys(id)).toBe(false);
  });

  it("should prune the smallest epochs, not the first inserted ones", () => {
    shufflingCache = new ShufflingCache(config, null, null, {maxShufflingCacheEpochs: 4});
    const epoch = 10;
    for (const e of [epoch - 2, epoch - 1, epoch, epoch + 1]) {
      shufflingCache["set"](shufflingAtEpoch(e), "0xcanonical");
    }

    // processState of a side-fork state of an older epoch inserts its previous, current and next shufflings
    for (const e of [epoch - 3, epoch - 2, epoch - 1]) {
      shufflingCache["set"](shufflingAtEpoch(e), "0xfork");
    }

    for (const e of [epoch - 2, epoch - 1, epoch, epoch + 1]) {
      expect(shufflingCache.getSync(e, "0xcanonical"), `epoch ${e}`).not.toBeNull();
    }
    expect(shufflingCache.getSync(epoch - 3, "0xfork")).toBeNull();
  });

  it("should not create epochs when reading", () => {
    shufflingCache = new ShufflingCache(config, null, null, {maxShufflingCacheEpochs: 2});
    shufflingCache["set"](shufflingAtEpoch(10), "0x00");
    shufflingCache["set"](shufflingAtEpoch(11), "0x00");

    expect(shufflingCache.getSync(20, "0x00")).toBeNull();
    expect(shufflingCache.has(21, "0x00")).toBe(false);
    shufflingCache["set"](shufflingAtEpoch(11), "0x01");

    expect(shufflingCache.getSync(10, "0x00")).not.toBeNull();
    expect(shufflingCache.getSync(11, "0x01")).not.toBeNull();
  });

  it("processState should resolve a pending promise", async () => {
    shufflingCache = new ShufflingCache(config, null, null, {maxShufflingCacheEpochs: 4});
    shufflingCache.insertPromise(currentEpoch, currentDecisionRoot);
    const shufflingRequest = shufflingCache.get(currentEpoch, currentDecisionRoot);

    shufflingCache.processState(new BeaconStateView(state));

    expect(await shufflingRequest).toEqual(state.epochCtx.currentShuffling);
    expect(shufflingCache.getSync(currentEpoch, currentDecisionRoot)).toEqual(state.epochCtx.currentShuffling);
  });

  it("cancelPromise should resolve waiters with null and remove the promise", async () => {
    shufflingCache.insertPromise(currentEpoch, "0x00");
    shufflingCache.insertPromise(currentEpoch, "0x01");
    const shufflingRequest = shufflingCache.get(currentEpoch, "0x00");

    shufflingCache.cancelPromise(currentEpoch, "0x00", ShufflingPromiseCancelReason.regenError);

    expect(await shufflingRequest).toBeNull();
    expect(await shufflingCache.get(currentEpoch, "0x00")).toBeNull();
    // the cancelled promise does not count toward the max promises anymore
    expect(() => shufflingCache.insertPromise(currentEpoch, "0x02")).not.toThrow();
  });

  it("pruning an epoch should resolve its pending promises with null", async () => {
    shufflingCache.insertPromise(currentEpoch, "0x00");
    const shufflingRequest = shufflingCache.get(currentEpoch, "0x00");

    shufflingCache["set"](shufflingAtEpoch(currentEpoch + 1), "0x01");

    expect(await shufflingRequest).toBeNull();
  });

  it("should return shuffling from promise", async () => {
    const previousEpoch = state.epochCtx.epoch - 1;
    const previousDecisionRoot = state.epochCtx.previousDecisionRoot;
    shufflingCache.insertPromise(previousEpoch, previousDecisionRoot);
    const shufflingRequest0 = shufflingCache.get(previousEpoch, previousDecisionRoot);
    const shufflingRequest1 = shufflingCache.get(previousEpoch, previousDecisionRoot);
    shufflingCache["set"](state.epochCtx.previousShuffling, previousDecisionRoot);
    expect(await shufflingRequest0).toEqual(state.epochCtx.previousShuffling);
    expect(await shufflingRequest1).toEqual(state.epochCtx.previousShuffling);
  });

  it("should support up to 2 promises at a time", async () => {
    // insert 2 promises at the same epoch
    shufflingCache.insertPromise(currentEpoch, "0x00");
    shufflingCache.insertPromise(currentEpoch, "0x01");
    // inserting other promise should throw error
    expect(() => shufflingCache.insertPromise(currentEpoch, "0x02")).toThrow();
  });
});
