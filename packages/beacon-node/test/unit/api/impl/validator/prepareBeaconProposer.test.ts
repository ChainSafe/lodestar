import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {getValidatorApi} from "../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../src/api/options.js";
import {ApiTestModules, getApiTestModules} from "../../../../utils/api.js";

describe("api/validator - prepareBeaconProposer", () => {
  let modules: ApiTestModules;
  let api: ReturnType<typeof getValidatorApi>;

  beforeEach(() => {
    modules = getApiTestModules();
    api = getValidatorApi(defaultApiOptions, modules);
    modules.chain.updateBeaconProposerData = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("stores a valid fee recipient", async () => {
    const proposers = [{validatorIndex: 0, feeRecipient: "0x" + "ab".repeat(20)}];
    await api.prepareBeaconProposer({proposers});
    expect(modules.chain.updateBeaconProposerData).toHaveBeenCalledWith(expect.any(Number), proposers);
  });

  it.each(["0xzz", "0x1234", "0x" + "ab".repeat(21), "ab".repeat(20)])(
    "rejects fee recipient %s and stores nothing",
    async (feeRecipient) => {
      const proposers = [
        {validatorIndex: 0, feeRecipient: "0x" + "ab".repeat(20)},
        {validatorIndex: 1, feeRecipient},
      ];
      await expect(api.prepareBeaconProposer({proposers})).rejects.toThrow("Invalid feeRecipient");
      expect(modules.chain.updateBeaconProposerData).not.toHaveBeenCalled();
    }
  );
});
