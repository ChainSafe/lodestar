import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, VoluntaryExitValidity} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {getBeaconPoolApi} from "../../../../../../src/api/impl/beacon/pool/index.js";
import {DeferredVoluntaryExitPool} from "../../../../../../src/chain/opPools/deferredVoluntaryExitPool.js";
import {ClockStopped} from "../../../../../mocks/clock.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";

describe("api - beacon - pool - submitPoolVoluntaryExit across the izar fork", () => {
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
      IZAR_FORK_EPOCH: 1,
    },
    Buffer.alloc(32)
  );
  const signedVoluntaryExit = ssz.phase0.SignedVoluntaryExit.defaultValue();

  let modules: ApiTestModules;
  let clock: ClockStopped;
  let getVoluntaryExitValidity: ReturnType<typeof vi.fn>;
  let api: ReturnType<typeof getBeaconPoolApi>;

  beforeEach(() => {
    modules = getApiTestModules({config});
    clock = new ClockStopped(0);
    // The check of the exit against the state does not depend on the fork
    getVoluntaryExitValidity = vi.fn().mockReturnValue(VoluntaryExitValidity.valid);
    modules.chain.getHeadStateAtCurrentEpoch.mockResolvedValue({
      slot: 0,
      getVoluntaryExitValidity,
    } as Partial<IBeaconStateView> as IBeaconStateView);
    Object.defineProperties(modules.chain, {
      clock: {value: clock},
      deferredVoluntaryExitPool: {value: new DeferredVoluntaryExitPool(modules.logger)},
    });
    modules.chain.opPool.hasSeenVoluntaryExit = vi.fn().mockReturnValue(false);
    modules.chain.opPool.insertVoluntaryExit = vi.fn();
    modules.network.publishVoluntaryExit = vi.fn().mockResolvedValue(1);
    api = getBeaconPoolApi(modules);
  });

  it("accepts a voluntary exit in the last slot before the fork", async () => {
    clock.setSlot(SLOTS_PER_EPOCH - 1);

    await api.submitPoolVoluntaryExit({signedVoluntaryExit});

    expect(modules.chain.opPool.insertVoluntaryExit).toHaveBeenCalledOnce();
    expect(modules.network.publishVoluntaryExit).toHaveBeenCalledOnce();
  });

  it.each([VoluntaryExitValidity.valid, VoluntaryExitValidity.shortTimeActive])(
    "rejects a voluntary exit with validity %s from the fork on",
    async (validity) => {
      clock.setSlot(SLOTS_PER_EPOCH);
      getVoluntaryExitValidity.mockReturnValue(validity);

      await expect(api.submitPoolVoluntaryExit({signedVoluntaryExit})).rejects.toMatchObject({statusCode: 400});

      expect(modules.chain.opPool.insertVoluntaryExit).not.toHaveBeenCalled();
      expect(modules.chain.deferredVoluntaryExitPool.has(0)).toBe(false);
      expect(modules.network.publishVoluntaryExit).not.toHaveBeenCalled();
    }
  );
});
