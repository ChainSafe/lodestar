import {
  EFFECTIVE_BALANCE_INCREMENT,
  FAR_FUTURE_EPOCH,
  MAX_EFFECTIVE_BALANCE_ELECTRA,
  MIN_ACTIVATION_BALANCE,
} from "@lodestar/params";
import {heze} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {CachedBeaconStateHeze} from "../types.js";
import {hasCompoundingWithdrawalCredential, isValidatorKnown, withSweepThreshold} from "../util/electra.js";
import {getSweepThreshold} from "../util/validator.js";

/**
 * Spec: https://github.com/ethereum/consensus-specs/blob/v1.7.0-beta.6/specs/_features/eip8148/beacon-chain.md#new-process_set_sweep_threshold_request
 */
export function processSetSweepThresholdRequest(
  state: CachedBeaconStateHeze,
  request: heze.SetSweepThresholdRequest
): void {
  // Every check only returns early, so bounding the threshold first is safe and lets it fit a number
  if (request.threshold > BigInt(MAX_EFFECTIVE_BALANCE_ELECTRA)) {
    return;
  }
  const threshold = Number(request.threshold);
  if (threshold < MIN_ACTIVATION_BALANCE || threshold % EFFECTIVE_BALANCE_INCREMENT !== 0) {
    return;
  }

  const validatorIndex = state.epochCtx.getValidatorIndex(request.validatorPubkey);
  if (!isValidatorKnown(state, validatorIndex)) {
    return;
  }

  const validator = state.validators.getReadonly(validatorIndex);
  const {withdrawalCredentials} = validator;
  if (!hasCompoundingWithdrawalCredential(withdrawalCredentials)) {
    return;
  }
  if (!byteArrayEquals(withdrawalCredentials.subarray(12), request.sourceAddress)) {
    return;
  }
  if (validator.exitEpoch !== FAR_FUTURE_EPOCH) {
    return;
  }
  if (getSweepThreshold(withdrawalCredentials) === threshold) {
    return;
  }
  if (threshold < state.balances.get(validatorIndex)) {
    return;
  }

  state.validators.get(validatorIndex).withdrawalCredentials = withSweepThreshold(withdrawalCredentials, threshold);
}
