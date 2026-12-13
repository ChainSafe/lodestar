import {describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {FAR_FUTURE_EPOCH, ForkName, SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {BeaconStateView, IBeaconStateView, createCachedBeaconState} from "@lodestar/state-transition";
import {toRootHex} from "@lodestar/utils";
import {CheckpointBalancesCache} from "../../../src/chain/balancesCache.js";
import {CheckpointHex} from "../../../src/chain/stateCache/types.js";
import {generateCachedState, generateState} from "../../utils/state.js";

describe("CheckpointBalancesCache", () => {
  const epoch = 3;
  const boundarySlot = epoch * SLOTS_PER_EPOCH;
  const rootR = new Uint8Array(32).fill(0xaa);
  const rootB = new Uint8Array(32).fill(0xbb);
  const slashedIndex = 3;

  function getState(slot: number, slashed: boolean, boundaryRoot: Uint8Array): IBeaconStateView {
    const cachedState = generateCachedState({slot});
    for (let s = boundarySlot - 1; s <= Math.min(slot, boundarySlot); s++) {
      cachedState.blockRoots.set(s % SLOTS_PER_HISTORICAL_ROOT, s < boundarySlot ? rootR : boundaryRoot);
    }
    if (slashed) {
      cachedState.validators.get(slashedIndex).slashed = true;
    }
    cachedState.commit();
    return new BeaconStateView(cachedState);
  }

  it("empty boundary slot: caches checkpoint state balances, not post-block state balances", () => {
    const checkpointState = getState(boundarySlot, false, rootR);
    const postState = getState(boundarySlot + 1, true, rootR);
    const requested: CheckpointHex[] = [];
    const cache = new CheckpointBalancesCache({
      get: (cp: CheckpointHex) => {
        requested.push(cp);
        return cp.epoch === epoch && cp.rootHex === toRootHex(rootR) ? checkpointState : null;
      },
    });

    cache.processState(toRootHex(new Uint8Array(32).fill(0xcc)), postState);

    expect(requested).toEqual([{epoch, rootHex: toRootHex(rootR)}]);
    const balances = cache.get({epoch, root: rootR, rootHex: toRootHex(rootR)});
    expect(balances).toEqual(checkpointState.getEffectiveBalanceIncrementsZeroInactive());
    expect(balances?.[slashedIndex]).toBeGreaterThan(0);
  });

  it("empty boundary slot: does not cache when the checkpoint state is unavailable", () => {
    const postState = getState(boundarySlot + 1, true, rootR);
    const cache = new CheckpointBalancesCache({get: () => null});

    cache.processState(toRootHex(new Uint8Array(32).fill(0xcc)), postState);

    expect(cache.get({epoch, root: rootR, rootHex: toRootHex(rootR)})).toBeUndefined();
  });

  it("block at boundary slot: caches its post-state balances", () => {
    const postState = getState(boundarySlot, true, rootB);
    const cache = new CheckpointBalancesCache({
      get: () => {
        throw Error("checkpoint state lookup not expected");
      },
    });

    cache.processState(toRootHex(rootB), postState);

    const balances = cache.get({epoch, root: rootB, rootHex: toRootHex(rootB)});
    expect(balances).toEqual(postState.getEffectiveBalanceIncrementsZeroInactive());
    expect(balances?.[slashedIndex]).toBe(0);
  });

  it("block at boundary slot: caches effective balances of pending and slashed validators separately", () => {
    const pendingIndex = 5;
    const config = getConfig(ForkName.phase0);
    const state = generateState({slot: boundarySlot}, config, true);
    // The shuffling is computed when the cached state is created, so the validator must be pending before that
    const pending = state.validators.get(pendingIndex);
    pending.activationEligibilityEpoch = epoch;
    pending.activationEpoch = FAR_FUTURE_EPOCH;
    state.validators.get(slashedIndex).slashed = true;
    state.commit();
    const postState = new BeaconStateView(
      createCachedBeaconState(state, {config: createBeaconConfig(config, state.genesisValidatorsRoot), pubkeyCache})
    );
    const cache = new CheckpointBalancesCache({
      get: () => {
        throw Error("checkpoint state lookup not expected");
      },
    });

    cache.processState(toRootHex(rootB), postState);

    const checkpoint = {epoch, root: rootB, rootHex: toRootHex(rootB)};
    const balances = cache.get(checkpoint);
    expect(balances?.[pendingIndex]).toBe(0);
    expect(balances?.[slashedIndex]).toBe(0);
    const allBalances = cache.getAll(checkpoint);
    expect(allBalances).toHaveLength(postState.validatorCount);
    expect(allBalances).toEqual(postState.effectiveBalanceIncrements.slice(0, postState.validatorCount));
    expect(allBalances?.[pendingIndex]).toBe(32);
    expect(allBalances?.[slashedIndex]).toBe(32);
  });

  it("retains four canonical checkpoints and scans each only once", () => {
    const cache = new CheckpointBalancesCache({
      get: () => {
        throw Error("checkpoint state lookup not expected");
      },
    });
    const checkpoints = [];
    for (let i = 0; i < 4; i++) {
      const checkpointEpoch = epoch + i;
      const root = new Uint8Array(32).fill(i + 1);
      const rootHex = toRootHex(root);
      const state = getState(checkpointEpoch * SLOTS_PER_EPOCH, false, root);
      const getBalances = vi.spyOn(state, "getEffectiveBalanceIncrementsZeroInactive");

      cache.processState(rootHex, state);
      cache.processState(rootHex, state);

      expect(getBalances, `checkpoint epoch ${checkpointEpoch}`).toHaveBeenCalledTimes(1);
      checkpoints.push({epoch: checkpointEpoch, root, rootHex});
    }
    for (const checkpoint of checkpoints) {
      expect(cache.get(checkpoint), `checkpoint epoch ${checkpoint.epoch}`).toBeDefined();
    }
  });

  it("empty boundary slot: entry does not depend on which epoch block is imported first", () => {
    const checkpointState = getState(boundarySlot, false, rootR);
    const withSlashing = getState(boundarySlot + 1, true, rootR);
    const withoutSlashing = getState(boundarySlot + 1, false, rootR);

    const results = [
      [withSlashing, withoutSlashing],
      [withoutSlashing, withSlashing],
    ].map((order) => {
      const cache = new CheckpointBalancesCache({get: () => checkpointState});
      for (const [i, state] of order.entries()) {
        cache.processState(toRootHex(new Uint8Array(32).fill(i + 1)), state);
      }
      return cache.get({epoch, root: rootR, rootHex: toRootHex(rootR)});
    });

    expect(results[0]).toEqual(checkpointState.getEffectiveBalanceIncrementsZeroInactive());
    expect(results[1]).toEqual(results[0]);
  });

  it("empty boundary slot: later block adds the entry once the checkpoint state is available", () => {
    const checkpointState = getState(boundarySlot, false, rootR);
    const postState = getState(boundarySlot + 1, true, rootR);
    let available: IBeaconStateView | null = null;
    const cache = new CheckpointBalancesCache({get: () => available});

    cache.processState(toRootHex(new Uint8Array(32).fill(0xcc)), postState);
    available = checkpointState;
    cache.processState(toRootHex(new Uint8Array(32).fill(0xdd)), postState);

    expect(cache.get({epoch, root: rootR, rootHex: toRootHex(rootR)})).toEqual(
      checkpointState.getEffectiveBalanceIncrementsZeroInactive()
    );
  });
});
