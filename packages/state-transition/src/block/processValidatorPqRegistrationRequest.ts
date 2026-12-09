import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {RootHex, ValidatorIndex, heze, ssz} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";
import {hasCompoundingWithdrawalCredential, isValidatorKnown} from "../util/electra.js";

type IndexedValidatorPqRegistration = {index: number; pqPubkeyHex: RootHex};

/**
 * Block-scoped index over `state.validatorPqRegistrations` for O(1) prefix uniqueness and overwrite lookups.
 * Only valid while `state.validatorPqRegistrations` is mutated exclusively via `upsert()`.
 */
export class IndexedValidatorPqRegistrations {
  private readonly pqPubkeyCounts = new Map<RootHex, number>();
  private readonly registrationByValidatorIndex = new Map<ValidatorIndex, IndexedValidatorPqRegistration>();

  constructor(private readonly state: CachedBeaconStateHeze) {
    state.validatorPqRegistrations.commit();
    const values = state.validatorPqRegistrations.getAllReadonlyValues();
    for (let i = 0; i < values.length; i++) {
      const registration = values[i];
      const pqPubkeyHex = toRootHex(registration.pqData.subarray(0, 32));
      this.incrementPqPubkey(pqPubkeyHex);
      if (!this.registrationByValidatorIndex.has(registration.validatorIndex)) {
        this.registrationByValidatorIndex.set(registration.validatorIndex, {index: i, pqPubkeyHex});
      }
    }
  }

  isPqPubkeyRegisteredByOther(validatorIndex: ValidatorIndex, pqPubkeyHex: RootHex): boolean {
    const count = this.pqPubkeyCounts.get(pqPubkeyHex) ?? 0;
    const ownCount = this.registrationByValidatorIndex.get(validatorIndex)?.pqPubkeyHex === pqPubkeyHex ? 1 : 0;
    return count > ownCount;
  }

  upsert(validatorIndex: ValidatorIndex, pqData: Uint8Array, pqPubkeyHex: RootHex): void {
    const existing = this.registrationByValidatorIndex.get(validatorIndex);
    if (existing !== undefined) {
      this.state.validatorPqRegistrations.get(existing.index).pqData = pqData;
      this.decrementPqPubkey(existing.pqPubkeyHex);
      this.incrementPqPubkey(pqPubkeyHex);
      existing.pqPubkeyHex = pqPubkeyHex;
      return;
    }

    const newIndex = this.state.validatorPqRegistrations.length;
    this.state.validatorPqRegistrations.push(
      ssz.heze.ValidatorPQRegistration.toViewDU({
        validatorIndex,
        pqData,
      })
    );
    this.registrationByValidatorIndex.set(validatorIndex, {index: newIndex, pqPubkeyHex});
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
  indexedRegistrations: IndexedValidatorPqRegistrations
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

  const pqPubkeyHex = toRootHex(request.pqData.subarray(0, 32));
  if (indexedRegistrations.isPqPubkeyRegisteredByOther(validatorIndex, pqPubkeyHex)) {
    return;
  }
  indexedRegistrations.upsert(validatorIndex, request.pqData, pqPubkeyHex);
}
