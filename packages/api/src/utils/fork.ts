import {
  ForkName,
  ForkPostAltair,
  ForkPostBellatrix,
  ForkPostDeneb,
  ForkPostElectra,
  ForkPostGloas,
  isForkPostAltair,
  isForkPostBellatrix,
  isForkPostDeneb,
  isForkPostElectra,
  isForkPostGloas,
} from "@lodestar/params";
import {SSZTypesFor, sszTypesFor} from "@lodestar/types";

export function toForkName(version: string): ForkName {
  // Teku returns fork as UPPERCASE
  version = version.toLowerCase();

  // The consensus specs name the fork after Heze `pq`
  if (version === "pq") return ForkName.izar;

  // Un-safe external data, validate version is known ForkName value
  if (!(version in ForkName)) throw Error(`Invalid version ${version}`);

  return version as ForkName;
}

export function getPostAltairForkTypes(fork: ForkName): SSZTypesFor<ForkPostAltair> {
  if (!isForkPostAltair(fork)) {
    throw Error(`Invalid fork=${fork} for post-altair fork types`);
  }

  return sszTypesFor(fork);
}

export function getPostBellatrixForkTypes(fork: ForkName): SSZTypesFor<ForkPostBellatrix> {
  if (!isForkPostBellatrix(fork)) {
    throw Error(`Invalid fork=${fork} for post-bellatrix fork types`);
  }

  return sszTypesFor(fork);
}

export function getPostDenebForkTypes(fork: ForkName): SSZTypesFor<ForkPostDeneb> {
  if (!isForkPostDeneb(fork)) {
    throw Error(`Invalid fork=${fork} for post-deneb fork types`);
  }

  return sszTypesFor(fork);
}

export function getPostElectraForkTypes(fork: ForkName): SSZTypesFor<ForkPostElectra> {
  if (!isForkPostElectra(fork)) {
    throw Error(`Invalid fork=${fork} for post-electra fork types`);
  }

  return sszTypesFor(fork);
}

export function getPostGloasForkTypes<F extends ForkPostGloas = ForkPostGloas>(fork: ForkName): SSZTypesFor<F> {
  if (!isForkPostGloas(fork)) {
    throw Error(`Invalid fork=${fork} for post-gloas fork types`);
  }

  return sszTypesFor(fork) as SSZTypesFor<F>;
}
