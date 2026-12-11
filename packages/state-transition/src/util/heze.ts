import {MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD} from "@lodestar/params";
import {BLSPubkey, ValidatorIndex, ssz} from "@lodestar/types";
import {byteArrayEquals, toHex} from "@lodestar/utils";
import {PqRegistrationPositions, pqPubkeyRegistrants} from "../cache/pqRegistrationCache.js";
import {CachedBeaconStateHeze} from "../types.js";

// Registrations serialize to fixed 80-byte entries, `validator_index` (8 bytes) then `pq_data` (72 bytes). Reading
// the serialized list avoids building a value object for every entry
const REGISTRATION_SIZE = 80;
const PQ_DATA_OFFSET = 8;
const PQ_PUBKEY_SIZE = 36;

function serializedRegistrations(state: CachedBeaconStateHeze): {bytes: Uint8Array; view: DataView; count: number} {
  const bytes = state.validatorPqRegistrations.serialize();
  return {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    count: bytes.length / REGISTRATION_SIZE,
  };
}

function validatorIndexAt(view: DataView, position: number): ValidatorIndex {
  const offset = position * REGISTRATION_SIZE;
  return view.getUint32(offset, true) + view.getUint32(offset + 4, true) * 2 ** 32;
}

/**
 * Positions of the state's validator PQ registrations, built on first use
 */
function getPqRegistrationPositions(state: CachedBeaconStateHeze): PqRegistrationPositions {
  const registrations = state.validatorPqRegistrations;
  const existing = state.epochCtx.pqRegistrationPositions;
  // A clone drops uncommitted changes of its parent. Only a change of length is detected here, so a state must be
  // committed before it is cloned
  if (existing !== null && existing.registrationsLen === registrations.length) {
    return existing;
  }

  const {view, count} = serializedRegistrations(state);
  const positions = new PqRegistrationPositions(new Uint32Array(state.validators.length), count);
  for (let i = 0; i < count; i++) {
    const validatorIndex = validatorIndexAt(view, i);
    if (positions.get(validatorIndex) === null) {
      positions.set(validatorIndex, i);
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

/**
 * Add every registration of the state to the shared `pqPubkeyRegistrants`, once per generation
 */
function addPqPubkeyRegistrants(state: CachedBeaconStateHeze, positions: PqRegistrationPositions): void {
  if (positions.registrantsGeneration === pqPubkeyRegistrants.generation) {
    return;
  }
  const {bytes, view, count} = serializedRegistrations(state);
  for (let i = 0; i < count; i++) {
    const offset = i * REGISTRATION_SIZE + PQ_DATA_OFFSET;
    pqPubkeyRegistrants.add(toHex(bytes.subarray(offset, offset + PQ_PUBKEY_SIZE)), validatorIndexAt(view, i));
  }
  // Shared copies hold the same registrations, so this holds for all of them
  positions.registrantsGeneration = pqPubkeyRegistrants.generation;
}

/**
 * Whether a validator other than `validatorIndex` registered `pqPubkey` in the state
 */
export function isPqPubkeyRegisteredByOther(
  state: CachedBeaconStateHeze,
  validatorIndex: ValidatorIndex,
  pqPubkey: Uint8Array,
  pqPubkeyHex: string
): boolean {
  const positions = getPqRegistrationPositions(state);
  addPqPubkeyRegistrants(state, positions);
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
    if (byteArrayEquals(registration.pqData.subarray(0, 36), pqPubkey)) {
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
  pqPubkeyHex: string
): void {
  const positions = getMutablePqRegistrationPositions(state);
  addPqPubkeyRegistrants(state, positions);
  // Overwritten keys stay until a clear. Adding the registrations again costs one pass over them,
  // which the additions since the last clear outnumber
  if (pqPubkeyRegistrants.count > 2 * positions.registrationsLen + MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD) {
    pqPubkeyRegistrants.clear();
    addPqPubkeyRegistrants(state, positions);
  }
  pqPubkeyRegistrants.add(pqPubkeyHex, validatorIndex);

  const registrations = state.validatorPqRegistrations;
  const position = positions.get(validatorIndex);
  if (position !== null) {
    const registration = registrations.get(position);
    if (registration.validatorIndex !== validatorIndex) {
      throw Error(`PQ registration positions out of sync validatorIndex=${validatorIndex} position=${position}`);
    }
    registration.pqData = pqData;
    return;
  }
  const newPosition = registrations.length;
  registrations.push(ssz.heze.ValidatorPQRegistration.toViewDU({validatorIndex, pqData}));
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
