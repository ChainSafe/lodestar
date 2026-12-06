import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {RootHex, ValidatorIndex, heze, ssz} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";
import {hasCompoundingWithdrawalCredential, isValidatorKnown} from "../util/electra.js";

/**
 * Block-scoped index over `state.validatorPqRegistrations` for O(1) prefix uniqueness and overwrite lookups.
 * Only valid while `state.validatorPqRegistrations` is mutated exclusively via `upsert()`.
 */
export class IndexedValidatorPqRegistrations {
  private readonly pqPubkeyCounts = new Map<RootHex, number>();
  private readonly indexByValidatorIndex = new Map<ValidatorIndex, number>();

  constructor(private readonly state: CachedBeaconStateHeze) {
    state.validatorPqRegistrations.commit();
    const values = state.validatorPqRegistrations.getAllReadonlyValues();
    for (let i = 0; i < values.length; i++) {
      const registration = values[i];
      this.incrementPqPubkey(toRootHex(registration.pqData.subarray(0, 32)));
      if (!this.indexByValidatorIndex.has(registration.validatorIndex)) {
        this.indexByValidatorIndex.set(registration.validatorIndex, i);
      }
    }
  }

  hasPqPubkey(pqPubkeyHex: RootHex): boolean {
    return this.pqPubkeyCounts.has(pqPubkeyHex);
  }

  upsert(validatorIndex: ValidatorIndex, pqData: Uint8Array, pqPubkeyHex: RootHex): void {
    const existingIndex = this.indexByValidatorIndex.get(validatorIndex);
    if (existingIndex !== undefined) {
      const registration = this.state.validatorPqRegistrations.get(existingIndex);
      const oldPqPubkeyHex = toRootHex(registration.pqData.subarray(0, 32));
      registration.pqData = pqData;
      this.decrementPqPubkey(oldPqPubkeyHex);
      this.incrementPqPubkey(pqPubkeyHex);
      return;
    }

    const newIndex = this.state.validatorPqRegistrations.length;
    this.state.validatorPqRegistrations.push(
      ssz.heze.ValidatorPQRegistration.toViewDU({
        validatorIndex,
        pqData,
      })
    );
    this.indexByValidatorIndex.set(validatorIndex, newIndex);
    this.incrementPqPubkey(pqPubkeyHex);
  }

  private incrementPqPubkey(pqPubkeyHex: RootHex): void {
    this.pqPubkeyCounts.set(pqPubkeyHex, (this.pqPubkeyCounts.get(pqPubkeyHex) ?? 0) + 1);
  }

  private decrementPqPubkey(pqPubkeyHex: RootHex): void {
    const count = this.pqPubkeyCounts.get(pqPubkeyHex);
    if (count === undefined || count <= 1) {
      this.pqPubkeyCounts.delete(pqPubkeyHex);
    } else {
      this.pqPubkeyCounts.set(pqPubkeyHex, count - 1);
    }
  }
}

export function processValidatorPqRegistrationRequest(
  state: CachedBeaconStateHeze,
  request: heze.ValidatorPQRegistrationRequest,
  indexedRegistrations?: IndexedValidatorPqRegistrations
): void {
  const validatorIndex = state.epochCtx.getValidatorIndex(request.validatorPubkey);
  if (!isValidatorKnown(state, validatorIndex)) {
    return;
  }

  const validator = state.validators.getReadonly(validatorIndex);
  if (validator.exitEpoch !== FAR_FUTURE_EPOCH) {
    return;
  }
  if (!hasCompoundingWithdrawalCredential(validator.withdrawalCredentials)) {
    return;
  }
  if (!byteArrayEquals(validator.withdrawalCredentials.subarray(12), request.sourceAddress)) {
    return;
  }

  const pqPubkey = request.pqData.subarray(0, 32);
  if (indexedRegistrations !== undefined) {
    const pqPubkeyHex = toRootHex(pqPubkey);
    if (indexedRegistrations.hasPqPubkey(pqPubkeyHex)) {
      return;
    }
    indexedRegistrations.upsert(validatorIndex, request.pqData, pqPubkeyHex);
    return;
  }

  const registrations = state.validatorPqRegistrations;
  let existingIndex = -1;
  for (let i = 0; i < registrations.length; i++) {
    const registration = registrations.getReadonly(i);
    if (byteArrayEquals(registration.pqData.subarray(0, 32), pqPubkey)) {
      return;
    }
    if (existingIndex === -1 && registration.validatorIndex === validatorIndex) {
      existingIndex = i;
    }
  }

  if (existingIndex !== -1) {
    registrations.get(existingIndex).pqData = request.pqData;
    return;
  }

  registrations.push(
    ssz.heze.ValidatorPQRegistration.toViewDU({
      validatorIndex,
      pqData: request.pqData,
    })
  );
}
