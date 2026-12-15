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
  const sourceIndex = state.epochCtx.getValidatorIndex(request.sourcePubkey);
  const targetIndex = state.epochCtx.getValidatorIndex(request.targetPubkey);
  if (!isValidatorKnown(state, sourceIndex) || !isValidatorKnown(state, targetIndex)) {
    return;
  }

  const sourceValidator = state.validators.getReadonly(sourceIndex);
  if (sourceValidator.exitEpoch !== FAR_FUTURE_EPOCH) {
    return;
  }
  if (!hasExecutionWithdrawalCredential(sourceValidator.withdrawalCredentials)) {
    return;
  }
  if (!byteArrayEquals(sourceValidator.withdrawalCredentials.subarray(12), request.sourceAddress)) {
    return;
  }

  if (sourceIndex === targetIndex) {
    if (isPqPubkeyRegisteredByOther(state, sourceIndex, request.pqData.subarray(0, 36))) {
      return;
    }
  } else {
    // Verify the PQ data is zeroed
    if (request.pqData.some((byte) => byte !== 0)) {
      return;
    }
    // Verify the source is not the target of a pending consolidation
    if (pendingConsolidationTargets.has(sourceIndex)) {
      return;
    }
    // Verify the target has registered for itself
    if (getValidatorPqRegistration(state, targetIndex)?.targetIndex !== targetIndex) {
      return;
    }
  }

  upsertValidatorPqRegistration(state, {
    validatorIndex: sourceIndex,
    targetIndex,
    pqData: request.pqData,
    sweepThreshold: request.sweepThreshold,
    slot: state.slot,
  });
}
