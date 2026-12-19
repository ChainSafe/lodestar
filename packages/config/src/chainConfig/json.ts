import {fromHex, toHex} from "@lodestar/utils";
import {validateBlobSchedule} from "../utils/validateBlobSchedule.js";
import {validateGasLimitSchedule} from "../utils/validateGasLimitSchedule.js";
import {
  BlobSchedule,
  BlobScheduleEntry,
  ChainConfig,
  GasLimitSchedule,
  GasLimitScheduleEntry,
  SpecJson,
  SpecValue,
  SpecValueTypeName,
  chainConfigTypes,
  isBlobSchedule,
  isGasLimitSchedule,
  isNumberList,
} from "./types.js";

const MAX_UINT64_JSON = "18446744073709551615";

export function chainConfigToJson(config: ChainConfig): SpecJson {
  const json: SpecJson = {};

  for (const key of Object.keys(chainConfigTypes) as (keyof ChainConfig)[]) {
    const value = config[key];
    if (value !== undefined) {
      json[key] = serializeSpecValue(value, chainConfigTypes[key]);
    }
  }

  return json;
}

/**
 * The consensus specs name the fork after Heze `PQ` (`PQ_FORK_VERSION`, `PQ_FORK_EPOCH`), Lodestar names it Izar
 */
const IZAR_CONFIG_ALIASES: Partial<Record<keyof ChainConfig, string>> = {
  IZAR_FORK_VERSION: "PQ_FORK_VERSION",
  IZAR_FORK_EPOCH: "PQ_FORK_EPOCH",
};

export function chainConfigFromJson(json: Record<string, unknown>): ChainConfig {
  const config = {} as ChainConfig;

  for (const [key, alias] of Object.entries(IZAR_CONFIG_ALIASES)) {
    if (alias === undefined || json[alias] === undefined) continue;
    if (json[key] === undefined) {
      json = {...json, [key]: json[alias]};
    } else if (String(json[key]).toLowerCase() !== String(json[alias]).toLowerCase()) {
      // A config may carry both names, they must then agree
      throw Error(`Config ${key} ${json[key]} differs from its alias ${alias} ${json[alias]}`);
    }
  }

  for (const key of Object.keys(chainConfigTypes) as (keyof ChainConfig)[]) {
    const value = json[key];
    if (value !== undefined) {
      config[key] = deserializeSpecValue(json[key], chainConfigTypes[key], key) as never;
    }
  }

  return config;
}

export function specValuesToJson(spec: Record<string, SpecValue>): SpecJson {
  const json: SpecJson = {};

  for (const key of Object.keys(spec)) {
    json[key] = serializeSpecValue(spec[key], toSpecValueTypeName(spec[key]));
  }

  return json;
}

/** Automatic inference of typeName. For critical variables define type names, else infer */
export function toSpecValueTypeName(value: SpecValue): SpecValueTypeName {
  if (value instanceof Uint8Array) return "bytes";
  if (typeof value === "number") return "number";
  if (typeof value === "bigint") return "bigint";
  if (typeof value === "string") return "string";
  if (isBlobSchedule(value)) return "blob_schedule";
  if (isGasLimitSchedule(value)) return "gas_limit_schedule";
  if (isNumberList(value)) return "number_list";
  throw Error(`Unknown value type ${value}`);
}

export function serializeSpecValue(
  value: SpecValue,
  typeName: SpecValueTypeName
): string | string[] | Record<keyof BlobScheduleEntry, string>[] | Record<keyof GasLimitScheduleEntry, string>[] {
  switch (typeName) {
    case "number":
      if (typeof value !== "number") {
        throw Error(`Invalid value ${value.toString()} expected number`);
      }
      if (value === Infinity) {
        return MAX_UINT64_JSON;
      }
      return value.toString(10);

    case "bigint":
      if (typeof value !== "bigint") {
        throw Error(`Invalid value ${value.toString()} expected bigint`);
      }
      return value.toString(10);

    case "bytes":
      if (!(value instanceof Uint8Array)) {
        throw Error(`Invalid value ${value.toString()} expected Uint8Array`);
      }
      return toHex(value);

    case "string":
      if (typeof value !== "string") {
        throw Error(`Invalid value ${value.toString()} expected string`);
      }
      return value;

    case "number_list":
      if (!isNumberList(value)) {
        throw Error(`Invalid value ${value.toString()} expected number[]`);
      }
      return value.map((item) => item.toString(10));

    case "blob_schedule":
      if (!isBlobSchedule(value)) {
        throw Error(`Invalid value ${value.toString()} expected BlobSchedule`);
      }

      return value.map(({EPOCH, MAX_BLOBS_PER_BLOCK}) => ({
        EPOCH: EPOCH === Infinity ? MAX_UINT64_JSON : EPOCH.toString(10),
        MAX_BLOBS_PER_BLOCK: MAX_BLOBS_PER_BLOCK === Infinity ? MAX_UINT64_JSON : MAX_BLOBS_PER_BLOCK.toString(10),
      }));

    case "gas_limit_schedule":
      if (!isGasLimitSchedule(value)) {
        throw Error(`Invalid value ${value.toString()} expected GasLimitSchedule`);
      }

      return value.map(({EPOCH, GAS_LIMIT}) => ({
        EPOCH: EPOCH === Infinity ? MAX_UINT64_JSON : EPOCH.toString(10),
        GAS_LIMIT: GAS_LIMIT === Infinity ? MAX_UINT64_JSON : GAS_LIMIT.toString(10),
      }));
  }
}

export function deserializeSpecValue(valueStr: unknown, typeName: SpecValueTypeName, keyName: string): SpecValue {
  if (typeName === "blob_schedule") {
    return deserializeBlobSchedule(valueStr);
  }
  if (typeName === "gas_limit_schedule") {
    return deserializeGasLimitSchedule(valueStr);
  }
  if (typeName === "number_list") {
    return deserializeNumberList(valueStr, keyName);
  }

  if (typeof valueStr !== "string") {
    throw Error(`Invalid ${keyName} value ${valueStr} expected string`);
  }

  switch (typeName) {
    case "number":
      if (valueStr === MAX_UINT64_JSON) {
        return Infinity;
      }
      return parseInt(valueStr, 10);

    case "bigint":
      return BigInt(valueStr);

    case "bytes":
      return fromHex(valueStr);

    case "string":
      return valueStr;
  }
}

/** A list is an array of decimal strings, which is also what an inline YAML list of integers is read as */
function deserializeNumberList(input: unknown, keyName: string): number[] {
  if (!Array.isArray(input)) {
    throw Error(`Invalid ${keyName} value ${input} expected array`);
  }

  return input.map((item, i) => {
    if (typeof item !== "string" || !/^(0|[1-9][0-9]*)$/.test(item)) {
      throw Error(`Invalid ${keyName}[${i}] value ${item} expected decimal string`);
    }
    const parsed = parseInt(item, 10);
    if (!Number.isSafeInteger(parsed)) {
      throw Error(`Invalid ${keyName}[${i}] value ${item} expected safe integer`);
    }
    return parsed;
  });
}

export function deserializeBlobSchedule(input: unknown): BlobSchedule {
  if (!Array.isArray(input)) {
    throw Error(`Invalid BLOB_SCHEDULE value ${input} expected array`);
  }

  const blobSchedule = input.map((entry, i) => {
    if (typeof entry !== "object" || entry === null) {
      throw Error(`Invalid BLOB_SCHEDULE[${i}] entry ${entry} expected object`);
    }

    const out = {} as BlobScheduleEntry;

    for (const key of ["EPOCH", "MAX_BLOBS_PER_BLOCK"] as Array<keyof BlobScheduleEntry>) {
      const value = entry[key];

      if (value === undefined) {
        throw Error(`Invalid BLOB_SCHEDULE[${i}] entry ${JSON.stringify(entry)} missing ${key}`);
      }

      if (typeof value !== "string") {
        throw Error(`Invalid BLOB_SCHEDULE[${i}].${key} value ${value} expected string`);
      }

      if (value === MAX_UINT64_JSON) {
        out[key] = Infinity;
      } else {
        const parsed = parseInt(value, 10);

        if (Number.isNaN(parsed)) {
          throw Error(`Invalid BLOB_SCHEDULE[${i}].${key} value ${value} expected number`);
        }

        out[key] = parsed;
      }
    }

    return out;
  });

  validateBlobSchedule(blobSchedule);

  return blobSchedule;
}

export function deserializeGasLimitSchedule(input: unknown): GasLimitSchedule {
  if (!Array.isArray(input)) {
    throw Error(`Invalid GAS_LIMIT_SCHEDULE value ${input} expected array`);
  }

  const gasLimitSchedule = input.map((entry, i) => {
    if (typeof entry !== "object" || entry === null) {
      throw Error(`Invalid GAS_LIMIT_SCHEDULE[${i}] entry ${entry} expected object`);
    }

    const out = {} as GasLimitScheduleEntry;

    for (const key of ["EPOCH", "GAS_LIMIT"] as Array<keyof GasLimitScheduleEntry>) {
      const value = entry[key];

      if (value === undefined) {
        throw Error(`Invalid GAS_LIMIT_SCHEDULE[${i}] entry ${JSON.stringify(entry)} missing ${key}`);
      }

      if (typeof value !== "string") {
        throw Error(`Invalid GAS_LIMIT_SCHEDULE[${i}].${key} value ${value} expected string`);
      }

      if (value === MAX_UINT64_JSON && key === "EPOCH") {
        out[key] = Infinity;
      } else {
        const parsed = key === "GAS_LIMIT" ? Number(value) : parseInt(value, 10);

        if (Number.isNaN(parsed)) {
          throw Error(`Invalid GAS_LIMIT_SCHEDULE[${i}].${key} value ${value} expected number`);
        }
        if (key === "GAS_LIMIT" && (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed))) {
          throw Error(`Invalid GAS_LIMIT_SCHEDULE[${i}].GAS_LIMIT value ${value} expected non-negative safe integer`);
        }

        out[key] = parsed;
      }
    }

    return out;
  });

  validateGasLimitSchedule(gasLimitSchedule);

  return gasLimitSchedule;
}
