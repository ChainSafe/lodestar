import {GossipActionError} from "./gossipValidation.js";

export enum AttesterSlashingErrorCode {
  ALREADY_EXISTS = "ATTESTATION_SLASHING_ERROR_ALREADY_EXISTS",
  DISABLED = "ATTESTATION_SLASHING_ERROR_DISABLED",
  INVALID = "ATTESTATION_SLASHING_ERROR_INVALID",
  INVALID_SIGNATURE = "ATTESTATION_SLASHING_ERROR_INVALID_SIGNATURE",
  /** [izar] Signed with BLS before the upgrade */
  PRE_IZAR = "ATTESTATION_SLASHING_ERROR_PRE_IZAR",
  /** Signed with XMSS, but the head state is from before the upgrade and only has the BLS keys */
  HEAD_STATE_PRE_IZAR = "ATTESTATION_SLASHING_ERROR_HEAD_STATE_PRE_IZAR",
  /** [izar] More signatures than a block can include */
  TOO_MANY_SIGNATURES = "ATTESTATION_SLASHING_ERROR_TOO_MANY_SIGNATURES",
}
export type AttesterSlashingErrorType =
  | {code: AttesterSlashingErrorCode.ALREADY_EXISTS}
  | {code: AttesterSlashingErrorCode.DISABLED}
  | {code: AttesterSlashingErrorCode.INVALID; error: Error}
  | {code: AttesterSlashingErrorCode.INVALID_SIGNATURE}
  | {code: AttesterSlashingErrorCode.PRE_IZAR}
  | {code: AttesterSlashingErrorCode.HEAD_STATE_PRE_IZAR}
  | {code: AttesterSlashingErrorCode.TOO_MANY_SIGNATURES; signatureCount: number};

export class AttesterSlashingError extends GossipActionError<AttesterSlashingErrorType> {}
