import {describe, expect, it} from "vitest";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {BeaconStateView, IBeaconStateView} from "@lodestar/state-transition";
import {toRootHex} from "@lodestar/utils";
import {CheckpointBalancesCache} from "../../../src/chain/balancesCache.js";
import {generateCachedState} from "../../utils/state.js";

describe("CheckpointBalancesCache", () => {
  const epoch = 3;
  const root = new Uint8Array(32).fill(0xaa);
  const checkpoint = {epoch, root};
  const checkpointWithHex = {epoch, root, rootHex: toRootHex(root)};
  const slashedIndex = 3;

  function getState(slashed: boolean): IBeaconStateView {
    const cachedState = generateCachedState({slot: epoch * SLOTS_PER_EPOCH});
    if (slashed) {
      cachedState.validators.get(slashedIndex).slashed = true;
    }
    cachedState.commit();
    return new BeaconStateView(cachedState);
  }

  it("caches the balances of the checkpoint state", () => {
    const checkpointState = getState(false);
    const cache = new CheckpointBalancesCache();

    cache.processCheckpointState(checkpoint, checkpointState);

    const balances = cache.get(checkpointWithHex);
    expect(balances).toEqual(checkpointState.getEffectiveBalanceIncrementsZeroInactive());
    expect(balances?.[slashedIndex]).toBeGreaterThan(0);
    expect(cache.get({...checkpointWithHex, epoch: epoch + 1})).toBeUndefined();
  });

  it("keeps the first entry for a checkpoint", () => {
    const checkpointState = getState(false);
    const cache = new CheckpointBalancesCache();

    cache.processCheckpointState(checkpoint, checkpointState);
    cache.processCheckpointState(checkpoint, getState(true));

    expect(cache.get(checkpointWithHex)).toEqual(checkpointState.getEffectiveBalanceIncrementsZeroInactive());
  });
});
