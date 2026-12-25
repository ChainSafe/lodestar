import {ACTIVE_PRESET} from "@lodestar/params";
import {defaultChainConfig} from "./default.js";
import {ChainConfig} from "./types.js";

export * from "./default.js";
export {
  chainConfigFromJson,
  chainConfigToJson,
  deserializeBlobSchedule,
  deserializeGasLimitSchedule,
  specValuesToJson,
} from "./json.js";
export {NotEqualParamsError, assertEqualParams} from "./params.js";
export * from "./types.js";

/**
 * Create an `ChainConfig`, filling in missing values with `defaults`, the preset defaults if not set
 */
export function createChainConfig(
  input: Partial<ChainConfig>,
  defaults: ChainConfig = defaultChainConfig
): ChainConfig {
  const config = {
    // Set the config first with default values
    ...defaults,
    // Override with input
    ...input,
  };

  // Set SLOT_DURATION_MS if SECONDS_PER_SLOT is provided but SLOT_DURATION_MS is not, and the other way around.
  // This is to provide backward compatibility until Gloas is live
  if (input.SLOT_DURATION_MS === undefined) {
    config.SLOT_DURATION_MS = config.SECONDS_PER_SLOT * 1000;
  } else if (input.SECONDS_PER_SLOT === undefined) {
    config.SECONDS_PER_SLOT = config.SLOT_DURATION_MS / 1000;
  }

  if (config.SLOT_DURATION_MS <= 0 || config.SLOT_DURATION_MS % 1000 !== 0) {
    throw Error(`Invalid SLOT_DURATION_MS ${config.SLOT_DURATION_MS} must be a positive multiple of 1000`);
  }

  // Assert that the preset matches the active preset
  if (config.PRESET_BASE !== ACTIVE_PRESET) {
    throw new Error(
      `Can only create a config for the active preset: ACTIVE_PRESET=${ACTIVE_PRESET} PRESET_BASE=${config.PRESET_BASE}`
    );
  }

  for (const [i, entry] of config.GAS_LIMIT_SCHEDULE.entries()) {
    if (entry.EPOCH < config.GLOAS_FORK_EPOCH) {
      throw Error(
        `Invalid GAS_LIMIT_SCHEDULE[${i}].EPOCH ${entry.EPOCH} must be greater than or equal to GLOAS_FORK_EPOCH ${config.GLOAS_FORK_EPOCH}`
      );
    }
  }

  return config;
}
