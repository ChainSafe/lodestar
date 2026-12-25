import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, IBeaconStateViewAltair} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {getBeaconRewardsApi} from "../../../../src/api/impl/beacon/rewards/index.js";
import {getBeaconStateApi} from "../../../../src/api/impl/beacon/state/index.js";
import * as stateUtils from "../../../../src/api/impl/beacon/state/utils.js";
import {getValidatorApi} from "../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../src/api/options.js";
import {SyncState} from "../../../../src/sync/index.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {ApiTestModules, getApiTestModules} from "../../../utils/api.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

describe("api - sync committees across the izar fork", () => {
  const izarForkEpoch = 1;
  const config = createBeaconConfig(
    {
      ...chainConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: izarForkEpoch,
    },
    Buffer.alloc(32)
  );
  const notSupported = {statusCode: 400, message: "Sync committees are no longer supported from izar"};
  let modules: ApiTestModules;

  beforeEach(() => {
    modules = getApiTestModules({config});
  });

  /** Set up the first slot of `epoch` with a head block of that slot */
  function setEpoch(epoch: number): void {
    const slot = epoch * SLOTS_PER_EPOCH;
    const state = {
      forkName: config.getForkName(slot),
      slot,
      epoch,
      validatorCount: 1,
      getValidator: () => ssz.phase0.Validator.defaultValue(),
      getIndexedSyncCommitteeAtEpoch: () => {
        // As the native state
        if (epoch >= izarForkEpoch) throw Error("Sync committee not available for pre-Altair state");
        return {validatorIndices: new Uint32Array([0, 0]), validatorIndexMap: new Map([[0, [0, 1]]])};
      },
    } as Partial<IBeaconStateViewAltair> as IBeaconStateView;
    const signedBlock = ssz[config.getForkName(slot) as ForkName.heze].SignedBeaconBlock.defaultValue();
    signedBlock.message.slot = slot;

    Object.defineProperty(modules.chain, "clock", {value: new ClockStopped(slot)});
    Object.defineProperty(modules.sync, "state", {value: SyncState.Synced});
    modules.chain.getHeadState.mockReturnValue(state);
    modules.forkChoice.getHead.mockReturnValue(generateProtoBlock({slot}));
    modules.chain.getCanonicalBlockAtSlot.mockResolvedValue({
      block: signedBlock,
      executionOptimistic: false,
      finalized: false,
    });
    modules.chain.getSyncCommitteeRewards = vi.fn().mockResolvedValue([]);
    vi.spyOn(stateUtils, "getStateResponseWithRegen").mockResolvedValue({
      state,
      executionOptimistic: false,
      finalized: false,
    });
  }

  it("returns the sync committees, duties and rewards of the last epoch before the fork", async () => {
    setEpoch(izarForkEpoch - 1);
    const stateApi = getBeaconStateApi(modules);
    const validatorApi = getValidatorApi(defaultApiOptions, modules);

    const {data: committees} = await stateApi.getEpochSyncCommittees({stateId: "head"});
    expect(committees).toMatchObject({validators: [0, 0]});
    const {data: duties} = await validatorApi.getSyncCommitteeDuties({epoch: izarForkEpoch - 1, indices: [0]});
    expect(duties).toHaveLength(1);
    const {data: rewards} = await getBeaconRewardsApi(modules).getSyncCommitteeRewards({blockId: 0, validatorIds: []});
    expect(rewards).toEqual([]);

    // A state from before the fork has sync committees for epochs after it, but they never serve
    await expect(stateApi.getEpochSyncCommittees({stateId: "head", epoch: izarForkEpoch})).rejects.toMatchObject(
      notSupported
    );
    await expect(validatorApi.getSyncCommitteeDuties({epoch: izarForkEpoch, indices: [0]})).rejects.toMatchObject(
      notSupported
    );
  });

  it("returns 400 from the fork on", async () => {
    setEpoch(izarForkEpoch);
    const stateApi = getBeaconStateApi(modules);
    const validatorApi = getValidatorApi(defaultApiOptions, modules);

    await expect(stateApi.getEpochSyncCommittees({stateId: "head"})).rejects.toMatchObject(notSupported);
    for (const epoch of [izarForkEpoch - 1, izarForkEpoch]) {
      await expect(stateApi.getEpochSyncCommittees({stateId: "head", epoch})).rejects.toMatchObject(notSupported);
      await expect(validatorApi.getSyncCommitteeDuties({epoch, indices: [0]})).rejects.toMatchObject(notSupported);
    }
    await expect(
      getBeaconRewardsApi(modules).getSyncCommitteeRewards({blockId: SLOTS_PER_EPOCH, validatorIds: []})
    ).rejects.toMatchObject(notSupported);
  });
});
