import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {getConfig} from "@lodestar/config/test-utils";
import {EPOCHS_PER_SYNC_COMMITTEE_PERIOD, ForkName, SLOTS_PER_EPOCH, SYNC_COMMITTEE_SIZE} from "@lodestar/params";
import {BeaconStateView} from "@lodestar/state-transition";
import {getBeaconStateApi} from "../../../../../../src/api/impl/beacon/state/index.js";
import * as stateUtils from "../../../../../../src/api/impl/beacon/state/utils.js";
import {getApiTestModules} from "../../../../../utils/api.js";
import {generateCachedAltairState} from "../../../../../utils/state.js";

describe("getEpochSyncCommittees", () => {
  // Second epoch of sync committee period 2
  const stateEpoch = 2 * EPOCHS_PER_SYNC_COMMITTEE_PERIOD + 1;
  const firstEpoch = 2 * EPOCHS_PER_SYNC_COMMITTEE_PERIOD;
  const lastEpoch = 4 * EPOCHS_PER_SYNC_COMMITTEE_PERIOD - 1;
  const stateId = "head";
  let api: ReturnType<typeof getBeaconStateApi>;

  beforeEach(() => {
    api = getBeaconStateApi(getApiTestModules({config: getConfig(ForkName.altair)}));
    vi.spyOn(stateUtils, "getStateResponseWithRegen").mockResolvedValue({
      state: new BeaconStateView(generateCachedAltairState({slot: stateEpoch * SLOTS_PER_EPOCH})),
      executionOptimistic: false,
      finalized: false,
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([undefined, firstEpoch, lastEpoch])("serves epoch %s in the current or next period", async (epoch) => {
    const {data} = await api.getEpochSyncCommittees({stateId, epoch});
    expect(data).toHaveProperty("validators.length", SYNC_COMMITTEE_SIZE);
  });

  it.each([firstEpoch - 1, lastEpoch + 1])("rejects epoch %i outside the current and next period", async (epoch) => {
    await expect(api.getEpochSyncCommittees({stateId, epoch})).rejects.toMatchObject({
      statusCode: 400,
      message: `Epoch ${epoch} is outside the current and next sync committee periods of state epoch ${stateEpoch}`,
    });
  });
});
