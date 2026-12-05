import {BLSPubkey, ValidatorIndex, ssz} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";

export function removeValidatorPqRegistration(state: CachedBeaconStateHeze, validatorIndex: ValidatorIndex): void {
  const registrations = state.validatorPqRegistrations;
  const length = registrations.length;
  if (length === 0) {
    return;
  }

  registrations.commit();
  const values = registrations.getAllReadonlyValues();
  const remaining = values.filter((registration) => registration.validatorIndex !== validatorIndex);
  if (remaining.length !== length) {
    state.validatorPqRegistrations = ssz.heze.ValidatorPQRegistrations.toViewDU(remaining);
  }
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
