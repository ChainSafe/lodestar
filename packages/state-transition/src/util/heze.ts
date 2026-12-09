import {BLSPubkey, RootHex, ValidatorIndex, ssz} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {PqRegistrationPositions, pqPubkeyRegistrants} from "../cache/pqRegistrationCache.js";
import {CachedBeaconStateHeze} from "../types.js";

/**
 * Positions of the state's validator PQ registrations, built on first use
 */
function getPqRegistrationPositions(state: CachedBeaconStateHeze): PqRegistrationPositions {
  const registrations = state.validatorPqRegistrations;
  const existing = state.epochCtx.pqRegistrationPositions;
  // A clone drops uncommitted changes of its parent, so its positions may describe another list
  if (existing !== null && existing.registrationsLen === registrations.length) {
    return existing;
  }

  registrations.commit();
  const values = registrations.getAllReadonlyValues();
  const positions = new PqRegistrationPositions(new Uint32Array(state.validators.length), values.length);
  for (let i = 0; i < values.length; i++) {
    if (positions.get(values[i].validatorIndex) === null) {
      positions.set(values[i].validatorIndex, i);
    }
  }
  state.epochCtx.pqRegistrationPositions = positions;
  return positions;
}

/**
 * Positions of the state's validator PQ registrations that no clone shares, for changing them
 */
function getMutablePqRegistrationPositions(state: CachedBeaconStateHeze): PqRegistrationPositions {
  const positions = getPqRegistrationPositions(state);
  if (!positions.shared) {
    return positions;
  }
  const copy = positions.clone();
  state.epochCtx.pqRegistrationPositions = copy;
  return copy;
}

function seedPqPubkeyRegistrants(state: CachedBeaconStateHeze, positions: PqRegistrationPositions): void {
  if (positions.seeded) {
    return;
  }
  state.validatorPqRegistrations.commit();
  for (const registration of state.validatorPqRegistrations.getAllReadonlyValues()) {
    pqPubkeyRegistrants.add(toRootHex(registration.pqData.subarray(0, 32)), registration.validatorIndex);
  }
  // Shared copies hold the same registrations, so this holds for all of them
  positions.seeded = true;
}

/**
 * Whether a validator other than `validatorIndex` registered `pqPubkey` in the state
 */
export function isPqPubkeyRegisteredByOther(
  state: CachedBeaconStateHeze,
  validatorIndex: ValidatorIndex,
  pqPubkey: Uint8Array,
  pqPubkeyHex: RootHex
): boolean {
  const positions = getPqRegistrationPositions(state);
  seedPqPubkeyRegistrants(state, positions);
  for (const candidate of pqPubkeyRegistrants.get(pqPubkeyHex)) {
    if (candidate === validatorIndex) {
      continue;
    }
    const position = positions.get(candidate);
    if (position === null) {
      continue;
    }
    const registration = state.validatorPqRegistrations.getReadonly(position);
    if (registration.validatorIndex !== candidate) {
      throw Error(`PQ registration positions out of sync validatorIndex=${candidate} position=${position}`);
    }
    if (byteArrayEquals(registration.pqData.subarray(0, 32), pqPubkey)) {
      return true;
    }
  }
  return false;
}

/**
 * Overwrite the registration of `validatorIndex` or append one
 */
export function upsertValidatorPqRegistration(
  state: CachedBeaconStateHeze,
  validatorIndex: ValidatorIndex,
  pqData: Uint8Array,
  pqPubkeyHex: RootHex
): void {
  const positions = getMutablePqRegistrationPositions(state);
  seedPqPubkeyRegistrants(state, positions);
  pqPubkeyRegistrants.add(pqPubkeyHex, validatorIndex);

  const registrations = state.validatorPqRegistrations;
  const position = positions.get(validatorIndex);
  if (position !== null) {
    registrations.get(position).pqData = pqData;
    return;
  }
  const newPosition = registrations.length;
  registrations.push(ssz.heze.ValidatorPQRegistration.toViewDU({validatorIndex, pqData}));
  positions.set(validatorIndex, newPosition);
  positions.registrationsLen = newPosition + 1;
}

export function removeValidatorPqRegistration(state: CachedBeaconStateHeze, validatorIndex: ValidatorIndex): void {
  if (getPqRegistrationPositions(state).get(validatorIndex) === null) {
    return;
  }

  const positions = getMutablePqRegistrationPositions(state);
  const registrations = state.validatorPqRegistrations;
  registrations.commit();
  const values = registrations.getAllReadonlyValues();
  const remaining = [];
  for (let position = 0; position < values.length; position++) {
    const registration = values[position];
    if (registration.validatorIndex === validatorIndex) {
      continue;
    }
    const indexedPosition = positions.get(registration.validatorIndex);
    if (indexedPosition === null) {
      throw Error(`PQ registration positions out of sync validatorIndex=${registration.validatorIndex}`);
    }
    if (indexedPosition === position && remaining.length !== position) {
      positions.set(registration.validatorIndex, remaining.length);
    }
    remaining.push(registration);
  }
  positions.set(validatorIndex, null);
  positions.registrationsLen = remaining.length;
  state.validatorPqRegistrations = ssz.heze.ValidatorPQRegistrations.toViewDU(remaining);
}

export function removeBuilderPqRegistration(state: CachedBeaconStateHeze, builderPubkey: BLSPubkey): void {
  const registrations = state.builderPqRegistrations;
  const length = registrations.length;
  if (length === 0) {
    return;
  }

  registrations.commit();
  const values = registrations.getAllReadonlyValues();
  const remaining = values.filter((registration) => !byteArrayEquals(registration.builderPubkey, builderPubkey));
  if (remaining.length !== length) {
    state.builderPqRegistrations = ssz.heze.BuilderPQRegistrations.toViewDU(remaining);
  }
}
