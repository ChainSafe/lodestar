import {GossipActionError} from "./gossipValidation.js";

export enum AttesterSlashingErrorCode {
  ALREADY_EXISTS = "ATTESTATION_SLASHING_ERROR_ALREADY_EXISTS",
  DISABLED = "ATTESTATION_SLASHING_ERROR_DISABLED",
  INVALID = "ATTESTATION_SLASHING_ERROR_INVALID",
  INVALID_SIGNATURE = "ATTESTATION_SLASHING_ERROR_INVALID_SIGNATURE",
  TARGET_EPOCH_IN_FUTURE_FORK = "ATTESTATION_SLASHING_ERROR_TARGET_EPOCH_IN_FUTURE_FORK",
}
export type AttesterSlashingErrorType =
  | {code: AttesterSlashingErrorCode.ALREADY_EXISTS}
  | {code: AttesterSlashingErrorCode.DISABLED}
  | {code: AttesterSlashingErrorCode.INVALID; error: Error}
  | {code: AttesterSlashingErrorCode.INVALID_SIGNATURE}
  | {code: AttesterSlashingErrorCode.TARGET_EPOCH_IN_FUTURE_FORK; targetEpoch: number};

export class AttesterSlashingError extends GossipActionError<AttesterSlashingErrorType> {}
