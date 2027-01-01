import {afterEach, describe, expect, it, vi} from "vitest";
import {getConfig} from "@lodestar/config/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {toRootHex} from "@lodestar/utils";
import {getValidatorApi} from "../../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../../src/api/options.js";
import {ZERO_HASH} from "../../../../../../src/constants/index.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";
import {zeroProtoBlock} from "../../../../../utils/state.js";

describe("get PTC duties api impl", () => {
  const config = getConfig(ForkName.gloas);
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

  // Validator clients often start well before genesis, so cover both a near and a distant genesis
  describe.each([
    {name: "a few slots", genesisTime: 12, clockEpoch: -1},
    {name: "more than one epoch", genesisTime: 10 * epochDurationSec, clockEpoch: -10},
  ])("genesis $name away", ({genesisTime, clockEpoch}) => {
    it.each([0, 1])("should accept epoch %i", async (epoch) => {
      setup(genesisTime);
      expect(modules.chain.clock.currentEpoch).toBe(clockEpoch);
      await expect(api.getPtcDuties({epoch, indices: [0]})).rejects.toBe(passedEpochCheck);
    });

    it("should reject epoch 2", async () => {
      setup(genesisTime);
      await expect(api.getPtcDuties({epoch: 2, indices: [0]})).rejects.toThrow(
        "Cannot get PTC duties for epoch more than one ahead"
      );
    });
  });

  it("skips unknown validator indices and returns duties for known indices", async () => {
    setup(0);
    const pubkeys = [new Uint8Array(48).fill(1), new Uint8Array(48).fill(2)];
    const ptcs = Array.from({length: SLOTS_PER_EPOCH}, (_, slot) =>
      slot === 0 ? Uint32Array.from([0]) : new Uint32Array()
    );
    const state = {
      forkName: ForkName.gloas,
      validatorCount: pubkeys.length,
      getValidator: (i: number) => ({pubkey: pubkeys[i]}),
      getEpochPTCs: () => ptcs,
      getShufflingDecisionRoot: () => toRootHex(ZERO_HASH),
    } as unknown as IBeaconStateView;
    modules.chain.getHeadStateAtCurrentEpoch.mockResolvedValue(state);
    modules.forkChoice.getHead.mockReturnValue(zeroProtoBlock);

    const mixed = await api.getPtcDuties({epoch: 0, indices: [0, 1, 2]});
    expect(mixed.data, "mixed known and unknown indices").toEqual([{pubkey: pubkeys[0], validatorIndex: 0, slot: 0}]);
    expect((await api.getPtcDuties({epoch: 0, indices: [2]})).data, "all unknown indices").toEqual([]);
  });
});
