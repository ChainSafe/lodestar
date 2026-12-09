import {Slot, ValidatorIndex} from "@lodestar/types";
import {LodestarError} from "@lodestar/utils";
import {SlashingProtectionBlock} from "../types.js";

export enum InvalidBlockErrorCode {
  /**
   * The block slot does not match the slot of the proposal duty
   */
  SLOT_MISMATCH = "ERR_INVALID_BLOCK_SLOT_MISMATCH",
  /**
   * The block proposer is not the validator asked to sign it
   */
  PROPOSER_INDEX_MISMATCH = "ERR_INVALID_BLOCK_PROPOSER_INDEX_MISMATCH",
  /**
   * The block has the same slot as a block from the DB
   */
  DOUBLE_BLOCK_PROPOSAL = "ERR_INVALID_BLOCK_DOUBLE_BLOCK_PROPOSAL",
  /**
   * The block is invalid because its slot is less than the lower bound slot for this validator.
   */
  SLOT_LESS_THAN_LOWER_BOUND = "ERR_INVALID_BLOCK_SLOT_LESS_THAN_LOWER_BOUND",
}

type InvalidBlockErrorType =
  | {
      code: InvalidBlockErrorCode.SLOT_MISMATCH;
      slot: Slot;
      dutySlot: Slot;
    }
  | {
      code: InvalidBlockErrorCode.PROPOSER_INDEX_MISMATCH;
      proposerIndex: ValidatorIndex;
      validatorIndex: ValidatorIndex;
    }
  | {
      code: InvalidBlockErrorCode.DOUBLE_BLOCK_PROPOSAL;
      block: SlashingProtectionBlock;
      block2: SlashingProtectionBlock;
    }
  | {
      code: InvalidBlockErrorCode.SLOT_LESS_THAN_LOWER_BOUND;
      slot: Slot;
      minSlot: Slot;
    };

export class InvalidBlockError extends LodestarError<InvalidBlockErrorType> {}
