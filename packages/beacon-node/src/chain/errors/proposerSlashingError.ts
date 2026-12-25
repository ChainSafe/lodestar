import {GossipActionError} from "./gossipValidation.js";

export enum ProposerSlashingErrorCode {
  ALREADY_EXISTS = "PROPOSER_SLASHING_ERROR_ALREADY_EXISTS",
  INVALID = "PROPOSER_SLASHING_ERROR_INVALID",
  INVALID_SIGNATURE = "PROPOSER_SLASHING_ERROR_INVALID_SIGNATURE",
  /** Signed with BLS before the upgrade */
  PRE_IZAR = "PROPOSER_SLASHING_ERROR_PRE_IZAR",
  /** Signed with XMSS, but the head state is from before the upgrade and only has the BLS keys */
  HEAD_STATE_PRE_IZAR = "PROPOSER_SLASHING_ERROR_HEAD_STATE_PRE_IZAR",
}
export type ProposerSlashingErrorType =
  | {code: ProposerSlashingErrorCode.ALREADY_EXISTS}
  | {code: ProposerSlashingErrorCode.INVALID; error: Error}
  | {code: ProposerSlashingErrorCode.INVALID_SIGNATURE}
  | {code: ProposerSlashingErrorCode.PRE_IZAR}
  | {code: ProposerSlashingErrorCode.HEAD_STATE_PRE_IZAR};

export class ProposerSlashingError extends GossipActionError<ProposerSlashingErrorType> {}
