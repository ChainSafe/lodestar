import {
  ChainConfig,
  ChainForkConfig,
  chainConfigFromJson,
  createChainConfig,
  createChainForkConfig,
} from "@lodestar/config";
import {ACTIVE_PRESET, PresetName} from "@lodestar/params";
import {NetworkName, getNetworkBeaconParams} from "../networks/index.js";
import {GlobalArgs, defaultNetwork, parseBeaconParamsArgs} from "../options/index.js";
import {readFile} from "../util/index.js";
import {IBeaconParamsUnparsed} from "./types.js";

type BeaconParamsArgs = {
  network?: NetworkName;
  paramsFile?: string;
  additionalParamsCli: IBeaconParamsUnparsed;
};

/** Anything a custom network does not schedule in its params file must never activate */
const unscheduledParams: Partial<ChainConfig> = {
  ALTAIR_FORK_EPOCH: Infinity,
  BELLATRIX_FORK_EPOCH: Infinity,
  CAPELLA_FORK_EPOCH: Infinity,
  DENEB_FORK_EPOCH: Infinity,
  ELECTRA_FORK_EPOCH: Infinity,
  FULU_FORK_EPOCH: Infinity,
  GLOAS_FORK_EPOCH: Infinity,
  HEZE_FORK_EPOCH: Infinity,
  IZAR_FORK_EPOCH: Infinity,
  BLOB_SCHEDULE: [],
  GAS_LIMIT_SCHEDULE: [],
};

/**
 * Convenience method to parse yargs CLI args and call getBeaconParams
 * @see getBeaconConfig
 */
export function getBeaconConfigFromArgs(args: GlobalArgs): {config: ChainForkConfig; network: string} {
  const config = createChainForkConfig(getBeaconParamsFromArgs(args));
  return {
    config,
    network: args.network ?? config.CONFIG_NAME ?? defaultNetwork,
  };
}

/**
 * Convenience method to parse yargs CLI args and call getBeaconParams
 * @see getBeaconParams
 */
export function getBeaconParamsFromArgs(args: GlobalArgs): ChainConfig {
  return getBeaconParams({
    network: args.network,
    paramsFile: args.paramsFile,
    additionalParamsCli: {
      ...parseBeaconParamsArgs(args as IBeaconParamsUnparsed),
    },
  });
}

/**
 * Initializes BeaconConfig with params
 * @see getBeaconParams
 */
export function getBeaconConfig(args: BeaconParamsArgs): ChainForkConfig {
  return createChainForkConfig(getBeaconParams(args));
}

/**
 * Computes merged IBeaconParams type from (in order)
 * - Network params (diff)
 * - existing params file
 * - CLI flags
 */
export function getBeaconParams({network, paramsFile, additionalParamsCli}: BeaconParamsArgs): ChainConfig {
  // Default network params
  const networkParams: Partial<ChainConfig> = network ? getNetworkBeaconParams(network) : {};
  // Existing user custom params from file
  const fileParams: Partial<ChainConfig> = paramsFile ? parsePartialChainConfigJson(readBeaconParams(paramsFile)) : {};
  // Params from CLI flags
  const cliParams: Partial<ChainConfig> = parsePartialChainConfigJson(additionalParamsCli);
  // A params file without config name only overrides mainnet params
  const configName = cliParams.CONFIG_NAME ?? fileParams.CONFIG_NAME ?? defaultNetwork;
  const isDefaultNetwork = !network && configName === defaultNetwork && ACTIVE_PRESET === PresetName.mainnet;
  const isCustomNetwork = !network && paramsFile && configName !== defaultNetwork;

  return createChainConfig(
    {
      ...networkParams,
      ...(isCustomNetwork ? unscheduledParams : {}),
      ...fileParams,
      ...cliParams,
    },
    isDefaultNetwork ? getNetworkBeaconParams(defaultNetwork) : undefined
  );
}

function readBeaconParams(filepath: string): IBeaconParamsUnparsed {
  return readFile(filepath) ?? {};
}

export function parsePartialChainConfigJson(input: Record<string, unknown>): Partial<ChainConfig> {
  return chainConfigFromJson(input);
}
