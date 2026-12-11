import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {heze, ssz} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";
import {IndexedBuilderState} from "./indexedBuilderState.js";

export function processBuilderPqRegistrationRequest(
  indexedState: IndexedBuilderState,
  request: heze.BuilderPQRegistrationRequest
): void {
  const state = indexedState.state as CachedBeaconStateHeze;
  const builderIndex = indexedState.findBuilderIndexByPubkey(request.builderPubkey);
  if (builderIndex === null) {
    return;
  }

  const builder = state.builders.getReadonly(builderIndex);
  if (builder.withdrawableEpoch !== FAR_FUTURE_EPOCH) {
    return;
  }
  if (!byteArrayEquals(builder.executionAddress, request.sourceAddress)) {
    return;
  }

  const registrations = state.builderPqRegistrations;
  registrations.commit();
  const values = registrations.getAllReadonlyValues();
  if (values.some((registration) => byteArrayEquals(registration.pqData, request.pqData))) {
    return;
  }

  const position = values.findIndex((registration) =>
    byteArrayEquals(registration.builderPubkey, request.builderPubkey)
  );
  if (position !== -1) {
    const registration = registrations.get(position);
    registration.pqData = request.pqData;
    registration.slot = state.slot;
    return;
  }

  registrations.push(
    ssz.heze.BuilderPQRegistration.toViewDU({
      builderPubkey: request.builderPubkey,
      pqData: request.pqData,
      slot: state.slot,
    })
  );
}
