import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {heze} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";
import {hasExecutionWithdrawalCredential, isValidatorKnown} from "../util/electra.js";
import {isPqPubkeyRegisteredByOther, upsertValidatorPqRegistration} from "../util/heze.js";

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

  const pqPubkey = request.pqData.subarray(0, 32);
  const pqPubkeyHex = toRootHex(pqPubkey);
  if (isPqPubkeyRegisteredByOther(state, validatorIndex, pqPubkey, pqPubkeyHex)) {
    return;
  }
  upsertValidatorPqRegistration(state, validatorIndex, request.pqData, pqPubkeyHex);
}
