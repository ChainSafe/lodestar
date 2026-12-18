import {afterEach, describe, expect, it, vi} from "vitest";
import {getConfig} from "@lodestar/config/test-utils";
import {ForkName, MAX_EFFECTIVE_BALANCE, SLOTS_PER_EPOCH} from "@lodestar/params";
import {BeaconStateView, calculateCommitteeAssignments} from "@lodestar/state-transition";
import {getValidatorApi} from "../../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../../src/api/options.js";
import {FAR_FUTURE_EPOCH} from "../../../../../../src/constants/index.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";
import {createCachedBeaconStateTest} from "../../../../../utils/cachedBeaconState.js";
import {generateState, zeroProtoBlock} from "../../../../../utils/state.js";
import {generateValidators} from "../../../../../utils/validator.js";

describe("get attester duties api impl", () => {
  const config = getConfig(ForkName.fulu);
  const epochDurationSec = (SLOTS_PER_EPOCH * config.SLOT_DURATION_MS) / 1000;
  const passedEpochCheck = new Error("passed epoch check");

  let api: ReturnType<typeof getValidatorApi>;
  let modules: ApiTestModules;

  function setup(genesisTime: number): void {
    vi.useFakeTimers({now: 0});
    modules = getApiTestModules({clock: "real", config, genesisTime});
    api = getValidatorApi(defaultApiOptions, modules);
    // Stop right after the epoch check, computing the duties is not under test
    modules.chain.getHeadStateAtCurrentEpoch.mockRejectedValue(passedEpochCheck);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns next epoch duties before the checkpoint shuffling is cached", async () => {
    const slot = 3 * SLOTS_PER_EPOCH;
    vi.useFakeTimers({now: slot * config.SLOT_DURATION_MS});
    modules = getApiTestModules({clock: "real", config, genesisTime: 0});
    api = getValidatorApi(defaultApiOptions, modules);

    const validators = generateValidators(SLOTS_PER_EPOCH, {
      activationEpoch: 0,
      exitEpoch: FAR_FUTURE_EPOCH,
      effectiveBalance: MAX_EFFECTIVE_BALANCE,
    });
    const state = generateState({slot, validators, balances: validators.map((v) => v.effectiveBalance)}, config);
    const checkpoint = new BeaconStateView(createCachedBeaconStateTest(state, config));
    modules.forkChoice.getHead.mockReturnValue({...zeroProtoBlock, slot: slot - 1});
    modules.chain.getHeadStateAtCurrentEpoch.mockResolvedValue(checkpoint);
    modules.chain.shufflingCache.get.mockResolvedValue(null);
    modules.chain.shufflingCache.getSync.mockReturnValue(null);

    const {data, meta} = await api.getAttesterDuties({epoch: 4, indices: [0]});
    const duty = calculateCommitteeAssignments(checkpoint.getNextShuffling(), [0]).get(0);
    expect(data).toEqual([{...duty, pubkey: validators[0].pubkey}]);
    expect(meta.dependentRoot).toBe(checkpoint.nextDecisionRoot);
  });

  // Validator clients often start well before genesis, so cover both a near and a distant genesis
  describe.each([
    {name: "a few slots", genesisTime: 12, clockEpoch: -1},
    {name: "more than one epoch", genesisTime: 10 * epochDurationSec, clockEpoch: -10},
  ])("genesis $name away", ({genesisTime, clockEpoch}) => {
    it.each([0, 1])("should accept epoch %i", async (epoch) => {
      setup(genesisTime);
      expect(modules.chain.clock.currentEpoch).toBe(clockEpoch);
      await expect(api.getAttesterDuties({epoch, indices: [0]})).rejects.toBe(passedEpochCheck);
    });

    it("should reject epoch 2", async () => {
      setup(genesisTime);
      await expect(api.getAttesterDuties({epoch: 2, indices: [0]})).rejects.toThrow(
        "Cannot get duties for epoch more than one ahead"
      );
    });
  });
});
