import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {heze} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";
import {hasExecutionWithdrawalCredential, isValidatorKnown} from "../util/electra.js";
import {getValidatorPqRegistration, isPqPubkeyRegisteredByOther, upsertValidatorPqRegistration} from "../util/heze.js";
import {PendingConsolidationTargets} from "./pendingConsolidationTargets.js";

export function processValidatorPqRegistrationRequest(
  state: CachedBeaconStateHeze,
  request: heze.ValidatorPQRegistrationRequest,
  pendingConsolidationTargets: PendingConsolidationTargets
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
  if (byteArrayEquals(request.targetPubkey, request.validatorPubkey)) {
    if (isPqPubkeyRegisteredByOther(state, validatorIndex, request.pqData.subarray(0, 40))) {
      return;
    }
  } else {
    // A consolidation has no PQ data and no sweep threshold
    if (request.pqData.some((byte) => byte !== 0)) {
      return;
    }
    if (request.sweepThreshold !== 0) {
      return;
    }

    const requestedTargetIndex = state.epochCtx.getValidatorIndex(request.targetPubkey);
    if (!isValidatorKnown(state, requestedTargetIndex)) {
      return;
    }
    targetIndex = requestedTargetIndex;

    // Verify the validator is not the target of a pending consolidation
    if (pendingConsolidationTargets.has(validatorIndex)) {
      return;
    }
    // Verify the target has registered for itself
    if (getValidatorPqRegistration(state, targetIndex)?.targetIndex !== targetIndex) {
      return;
    }
  }

  upsertValidatorPqRegistration(state, {
    validatorIndex,
    pqData: request.pqData,
    targetIndex,
    sweepThreshold: request.sweepThreshold,
    slot: state.slot,
  });
}
