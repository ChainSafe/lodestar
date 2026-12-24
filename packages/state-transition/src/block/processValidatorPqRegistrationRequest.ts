import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {heze} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";
import {hasExecutionWithdrawalCredential, isValidatorKnown} from "../util/electra.js";
import {getValidatorPqRegistration, isPqPubkeyRegisteredByOther, upsertValidatorPqRegistration} from "../util/heze.js";
import {isActiveValidator} from "../util/validator.js";

export function processValidatorPqRegistrationRequest(
  state: CachedBeaconStateHeze,
  request: heze.ValidatorPQRegistrationRequest
): void {
  const validatorIndex = state.epochCtx.getValidatorIndex(request.validatorPubkey);
  if (!isValidatorKnown(state, validatorIndex)) {
    return;
  }

  const validator = state.validators.getReadonly(validatorIndex);
  if (validator.exitEpoch !== FAR_FUTURE_EPOCH) {
    return;
  }
  if (!hasExecutionWithdrawalCredential(validator.withdrawalCredentials)) {
    return;
  }
  if (!byteArrayEquals(validator.withdrawalCredentials.subarray(12), request.sourceAddress)) {
    return;
  }

  let targetIndex = validatorIndex;
  let pqData = request.pqData;
  // A request is a consolidation if the first 32 bytes of its PQ data are zero
  if (request.pqData.subarray(0, 32).every((byte) => byte === 0)) {
    // The last 48 bytes of the PQ data are the public key of the target
    const requestedTargetIndex = state.epochCtx.getValidatorIndex(request.pqData.subarray(32));
    if (!isValidatorKnown(state, requestedTargetIndex) || requestedTargetIndex === validatorIndex) {
      return;
    }
    targetIndex = requestedTargetIndex;

    if (request.sweepThreshold !== 0) {
      return;
    }
    const targetValidator = state.validators.getReadonly(targetIndex);
    if (!isActiveValidator(targetValidator, state.epochCtx.epoch)) {
      return;
    }
    if (targetValidator.exitEpoch !== FAR_FUTURE_EPOCH) {
      return;
    }
    // Verify the target has registered for itself
    if (getValidatorPqRegistration(state, targetIndex)?.targetIndex !== targetIndex) {
      return;
    }
    pqData = new Uint8Array(80);
  } else if (isPqPubkeyRegisteredByOther(state, validatorIndex, request.pqData.subarray(0, 40))) {
    return;
  }

  upsertValidatorPqRegistration(state, {
    validatorIndex,
    pqData,
    targetIndex,
    sweepThreshold: request.sweepThreshold,
    slot: state.slot,
  });
}
