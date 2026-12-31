import {describe, expect, it} from "vitest";
import {FAR_FUTURE_EPOCH, MAX_EFFECTIVE_BALANCE, SLOTS_PER_EPOCH} from "@lodestar/params";
import {beforeProcessEpoch} from "../../../src/cache/epochTransitionCache.js";
import {computeSyncParticipantReward} from "../../../src/util/syncCommittee.js";
import {generateCachedAltairState} from "../../utils/state.js";
import {generateValidators} from "../../utils/validator.js";

describe("EpochCache", () => {
  it("afterProcessEpoch floors total active balance at one increment as get_total_balance does", () => {
    const state = generateCachedAltairState({
      slot: SLOTS_PER_EPOCH - 1,
      validators: generateValidators(2, {
        activation: 0,
        exit: 1,
        withdrawableEpoch: FAR_FUTURE_EPOCH,
        balance: MAX_EFFECTIVE_BALANCE,
      }),
    });
    const cache = beforeProcessEpoch(state);
    cache.nextEpochTotalActiveBalanceByIncrement = 0;
    state.slot++;
    state.epochCtx.afterProcessEpoch(state, cache);

    expect(state.epochCtx.totalActiveBalanceIncrements).toBe(1);
    expect(state.epochCtx.syncParticipantReward).toBe(computeSyncParticipantReward(state.config, 1, 1));
  });
});
