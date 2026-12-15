import {CompositeViewDU} from "@chainsafe/ssz";
import {MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD} from "@lodestar/params";
import {BLSPubkey, ValidatorIndex, heze, ssz} from "@lodestar/types";
import {byteArrayEquals, toHex} from "@lodestar/utils";
import {PqRegistrationPositions, pqPubkeyRegistrants} from "../cache/pqRegistrationCache.js";
import {CachedBeaconStateHeze} from "../types.js";

function getPqRegistrationPositions(state: CachedBeaconStateHeze): PqRegistrationPositions {
  const registrations = state.validatorPqRegistrations;
  const existing = state.pqRegistrationPositions;
  // A clone drops uncommitted changes of its parent. Only a change of length is detected here, so a state must be
  // committed before it is cloned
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
  state.pqRegistrationPositions = positions;
  return positions;
}

function getMutablePqRegistrationPositions(state: CachedBeaconStateHeze): PqRegistrationPositions {
  const positions = getPqRegistrationPositions(state);
  if (!positions.shared) {
    return positions;
  }
  const copy = positions.clone();
  state.pqRegistrationPositions = copy;
  return copy;
}

function addPqPubkeyRegistrants(state: CachedBeaconStateHeze, positions: PqRegistrationPositions): void {
  if (positions.registrantsGeneration === pqPubkeyRegistrants.generation) {
    return;
  }
  state.validatorPqRegistrations.commit();
  for (const registration of state.validatorPqRegistrations.getAllReadonlyValues()) {
    // Consolidations have no PQ data
    if (registration.targetIndex !== registration.validatorIndex) {
      continue;
    }
    pqPubkeyRegistrants.add(toHex(registration.pqData.subarray(0, 36)), registration.validatorIndex);
  }
  // Shared copies hold the same registrations, so this holds for all of them
  positions.registrantsGeneration = pqPubkeyRegistrants.generation;
}

export function getValidatorPqRegistration(
  state: CachedBeaconStateHeze,
  validatorIndex: ValidatorIndex
): CompositeViewDU<typeof ssz.heze.ValidatorPQRegistration> | null {
  const position = getPqRegistrationPositions(state).get(validatorIndex);
  if (position === null) {
    return null;
  }
  const registration = state.validatorPqRegistrations.getReadonly(position);
  if (registration.validatorIndex !== validatorIndex) {
    throw Error(`PQ registration positions out of sync validatorIndex=${validatorIndex} position=${position}`);
  }
  return registration;
}

export function isPqPubkeyRegisteredByOther(
  state: CachedBeaconStateHeze,
  validatorIndex: ValidatorIndex,
  pqPubkey: Uint8Array
): boolean {
  const positions = getPqRegistrationPositions(state);
  addPqPubkeyRegistrants(state, positions);
  for (const candidate of pqPubkeyRegistrants.get(toHex(pqPubkey))) {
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
    // Consolidations have no PQ data
    if (registration.targetIndex !== candidate) {
      continue;
    }
    if (byteArrayEquals(registration.pqData.subarray(0, 36), pqPubkey)) {
      return true;
    }
  }
  return false;
}

export function upsertValidatorPqRegistration(
  state: CachedBeaconStateHeze,
  registration: heze.ValidatorPQRegistration
): void {
  const {validatorIndex, targetIndex, pqData, sweepThreshold, slot} = registration;
  const positions = getMutablePqRegistrationPositions(state);
  // Consolidations have no PQ data
  if (targetIndex === validatorIndex) {
    addPqPubkeyRegistrants(state, positions);
    // Overwritten keys stay until a clear. Adding the registrations again costs one pass over them,
    // which the additions since the last clear outnumber
    if (
      pqPubkeyRegistrants.count >
      2 * positions.registrationsLen + MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD
    ) {
      pqPubkeyRegistrants.clear();
      addPqPubkeyRegistrants(state, positions);
    }
    pqPubkeyRegistrants.add(toHex(pqData.subarray(0, 36)), validatorIndex);
  }

  const registrations = state.validatorPqRegistrations;
  const position = positions.get(validatorIndex);
  if (position !== null) {
    const existing = registrations.get(position);
    if (existing.validatorIndex !== validatorIndex) {
      throw Error(`PQ registration positions out of sync validatorIndex=${validatorIndex} position=${position}`);
    }
    existing.targetIndex = targetIndex;
    existing.pqData = pqData;
    existing.sweepThreshold = sweepThreshold;
    existing.slot = slot;
    return;
  }
  const newPosition = registrations.length;
  registrations.push(ssz.heze.ValidatorPQRegistration.toViewDU(registration));
  positions.set(validatorIndex, newPosition);
  positions.registrationsLen = newPosition + 1;
}

export function removeValidatorPqRegistration(state: CachedBeaconStateHeze, validatorIndex: ValidatorIndex): void {
  const position = getPqRegistrationPositions(state).get(validatorIndex);
  if (position === null) {
    return;
  }

  const positions = getMutablePqRegistrationPositions(state);
  const registrations = state.validatorPqRegistrations;
  if (registrations.getReadonly(position).validatorIndex !== validatorIndex) {
    throw Error(`PQ registration positions out of sync validatorIndex=${validatorIndex} position=${position}`);
  }
  const lastPosition = registrations.length - 1;
  if (position !== lastPosition) {
    const last = registrations.getReadonly(lastPosition);
    registrations.set(position, last);
    positions.set(last.validatorIndex, position);
  }
  positions.set(validatorIndex, null);
  positions.registrationsLen = lastPosition;
  state.validatorPqRegistrations = registrations.sliceTo(lastPosition - 1);
}

export function removeBuilderPqRegistration(state: CachedBeaconStateHeze, builderPubkey: BLSPubkey): void {
  const registrations = state.builderPqRegistrations;
  registrations.commit();
  const values = registrations.getAllReadonlyValues();
  const position = values.findIndex((registration) => byteArrayEquals(registration.builderPubkey, builderPubkey));
  if (position === -1) {
    return;
  }

  const lastPosition = values.length - 1;
  if (position !== lastPosition) {
    registrations.set(position, registrations.getReadonly(lastPosition));
  }
  state.builderPqRegistrations = registrations.sliceTo(lastPosition - 1);
}
