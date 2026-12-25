import {afterEach, describe, expect, it, vi} from "vitest";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {BeaconStateView} from "@lodestar/state-transition";
import {getBeaconStateApi} from "../../../../../../src/api/impl/beacon/state/index.js";
import * as stateUtils from "../../../../../../src/api/impl/beacon/state/utils.js";
import {getApiTestModules} from "../../../../../utils/api.js";
import {generateCachedElectraState} from "../../../../../utils/state.js";

describe("getEpochCommittees", () => {
  afterEach(() => vi.restoreAllMocks());

  it("serves the committees of a state whose shuffling is no longer cached", async () => {
    const state = new BeaconStateView(generateCachedElectraState());
    vi.spyOn(stateUtils, "getStateResponseWithRegen").mockResolvedValue({
      state,
      executionOptimistic: false,
      finalized: true,
    });
    const modules = getApiTestModules();
    modules.chain.shufflingCache.get.mockResolvedValue(null);

    const {data} = await getBeaconStateApi(modules).getEpochCommittees({stateId: state.slot, slot: state.slot});

    const committees = state.getShufflingAtEpoch(state.epoch).committees[state.slot % SLOTS_PER_EPOCH];
    expect(data).toEqual(
      committees.map((committee, index) => ({index, slot: state.slot, validators: Array.from(committee)}))
    );
  });
});
