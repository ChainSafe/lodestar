import fs from "node:fs";
import yaml from "js-yaml";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {ChainConfig} from "@lodestar/config";
import {getBeaconParams} from "../../../src/config/index.js";
import {getNetworkBeaconParams, networkNames} from "../../../src/networks/index.js";
import {getTestdirPath} from "../../utils.js";

describe("config / beaconParams", () => {
  const GENESIS_FORK_VERSION_MAINNET = "0x00000000";
  const GENESIS_FORK_VERSION_HOODI = "0x10000910";
  const GENESIS_FORK_VERSION_FILE = "0x00009902";
  const GENESIS_FORK_VERSION_CLI = "0x00009903";
  const networkName = "hoodi";
  const paramsFilepath = getTestdirPath("./test-config.yaml");
  const customParamsFilepath = getTestdirPath("./test-custom-config.yaml");

  const testCases: {
    id: string;
    kwargs: Parameters<typeof getBeaconParams>[0];
    GENESIS_FORK_VERSION: string;
  }[] = [
    {
      id: "Params defaults > returns mainnet",
      kwargs: {
        additionalParamsCli: {},
      },
      GENESIS_FORK_VERSION: GENESIS_FORK_VERSION_MAINNET,
    },
    {
      id: "Params from network > returns network",
      kwargs: {
        network: networkName,
        additionalParamsCli: {},
      },
      GENESIS_FORK_VERSION: GENESIS_FORK_VERSION_HOODI,
    },
    {
      id: "Params from network & file > returns file",
      kwargs: {
        network: networkName,
        paramsFile: paramsFilepath,
        additionalParamsCli: {},
      },
      GENESIS_FORK_VERSION: GENESIS_FORK_VERSION_FILE,
    },
    {
      id: "Params from network & file & CLI > returns CLI",
      kwargs: {
        network: networkName,
        paramsFile: paramsFilepath,
        additionalParamsCli: {GENESIS_FORK_VERSION: GENESIS_FORK_VERSION_CLI},
      },
      GENESIS_FORK_VERSION: GENESIS_FORK_VERSION_CLI,
    },
  ];

  beforeAll(() => {
    fs.writeFileSync(paramsFilepath, yaml.dump({GENESIS_FORK_VERSION: GENESIS_FORK_VERSION_FILE}));
  });

  afterAll(() => {
    if (fs.existsSync(paramsFilepath)) fs.unlinkSync(paramsFilepath);
    if (fs.existsSync(customParamsFilepath)) fs.unlinkSync(customParamsFilepath);
  });

  it("does not schedule forks missing in the params file of a custom network", () => {
    fs.writeFileSync(customParamsFilepath, yaml.dump({CONFIG_NAME: "devnet", FULU_FORK_EPOCH: "5"}));
    const params = getBeaconParams({paramsFile: customParamsFilepath, additionalParamsCli: {}});

    const scheduledForks = Object.entries(params).filter(
      ([key, value]) => key.endsWith("_FORK_EPOCH") && value !== Infinity
    );
    expect(scheduledForks).toEqual([["FULU_FORK_EPOCH", 5]]);
    expect(params.BLOB_SCHEDULE).toEqual([]);
    expect(params.GAS_LIMIT_SCHEDULE).toEqual([]);
  });

  it.each([{}, {CONFIG_NAME: "mainnet"}])("keeps the mainnet schedule for a params file with %o", (fileParams) => {
    fs.writeFileSync(customParamsFilepath, yaml.dump({...fileParams, MIN_GENESIS_TIME: "1"}));
    const params = getBeaconParams({paramsFile: customParamsFilepath, additionalParamsCli: {}});
    const {GLOAS_FORK_EPOCH, BLOB_SCHEDULE, GAS_LIMIT_SCHEDULE} = getNetworkBeaconParams("mainnet");
    expect(params).toMatchObject({MIN_GENESIS_TIME: 1, GLOAS_FORK_EPOCH, BLOB_SCHEDULE, GAS_LIMIT_SCHEDULE});
  });

  it.each(testCases)("$id", ({kwargs, GENESIS_FORK_VERSION}) => {
    const params = getBeaconParams(kwargs);
    expect(toHexString(params.GENESIS_FORK_VERSION)).toBe(GENESIS_FORK_VERSION);
  });

  it("uses the mainnet network params without network and params file", () => {
    const params = getBeaconParams({additionalParamsCli: {}});
    expect(params).toEqual(getBeaconParams({network: "mainnet", additionalParamsCli: {}}));
    expect(params.ATTESTER_SLASHINGS_DISABLED_EPOCH).toBe(501248);
  });

  it.each([
    {fileParams: {}, expected: 501248},
    {fileParams: {CONFIG_NAME: "mainnet"}, expected: 501248},
    {fileParams: {CONFIG_NAME: "mainnet", ATTESTER_SLASHINGS_DISABLED_EPOCH: "7"}, expected: 7},
    {fileParams: {CONFIG_NAME: "devnet"}, expected: Infinity},
  ])("only applies mainnet network params to a mainnet params file, $fileParams", ({fileParams, expected}) => {
    fs.writeFileSync(customParamsFilepath, yaml.dump({...fileParams, MIN_GENESIS_TIME: "1"}));
    const params = getBeaconParams({paramsFile: customParamsFilepath, additionalParamsCli: {}});
    expect(params.MIN_GENESIS_TIME).toBe(1);
    expect(params.ATTESTER_SLASHINGS_DISABLED_EPOCH).toBe(expected);
  });

  it.each([{SECONDS_PER_SLOT: "6"}, {SLOT_DURATION_MS: "6000"}])(
    "derives the slot duration from %o without network and params file",
    (additionalParamsCli) => {
      const params = getBeaconParams({additionalParamsCli});
      expect(params.SECONDS_PER_SLOT).toBe(6);
      expect(params.SLOT_DURATION_MS).toBe(6000);
    }
  );

  it.each(networkNames.filter((name) => name !== "mainnet"))(
    "%s does not inherit mainnet activation epochs",
    (name) => {
      const mainnetParams = getNetworkBeaconParams("mainnet");
      const params = getNetworkBeaconParams(name);
      const activationKeys = (Object.keys(mainnetParams) as (keyof ChainConfig)[]).filter(
        (key) => key.endsWith("_FORK_EPOCH") || key === "ATTESTER_SLASHINGS_DISABLED_EPOCH"
      );
      for (const key of activationKeys) {
        if (mainnetParams[key] !== Infinity) {
          expect(params[key], `${name} inherits ${key} from mainnet`).not.toBe(mainnetParams[key]);
        }
      }
    }
  );
});
