import {describe, expect, it} from "vitest";
import {phase0} from "../../src/types.js";
import {
  GeneralValidatorStatus,
  ValidatorStatus,
  getValidatorStatus,
  mapToGeneralStatus,
} from "../../src/utils/validatorStatus.js";

describe("getValidatorStatus", () => {
  it("should return PENDING_INITIALIZED", () => {
    const validator = {
      activationEpoch: 1,
      activationEligibilityEpoch: Infinity,
    } as phase0.Validator;
    const currentEpoch = 0;
    const status = getValidatorStatus(validator, 32e9, currentEpoch);
    expect(status).toBe("pending_initialized");
  });
  it("should return PENDING_QUEUED", () => {
    const validator = {
      activationEpoch: 1,
      activationEligibilityEpoch: 101010101101010,
    } as phase0.Validator;
    const currentEpoch = 0;
    const status = getValidatorStatus(validator, 32e9, currentEpoch);
    expect(status).toBe("pending_queued");
  });
  it("should return ACTIVE_ONGOING", () => {
    const validator = {
      activationEpoch: 1,
      exitEpoch: Infinity,
    } as phase0.Validator;
    const currentEpoch = 1;
    const status = getValidatorStatus(validator, 32e9, currentEpoch);
    expect(status).toBe("active_ongoing");
  });
  it("should return ACTIVE_SLASHED", () => {
    const validator = {
      activationEpoch: 1,
      exitEpoch: 101010101101010,
      slashed: true,
    } as phase0.Validator;
    const currentEpoch = 1;
    const status = getValidatorStatus(validator, 32e9, currentEpoch);
    expect(status).toBe("active_slashed");
  });
  it("should return ACTIVE_EXITING", () => {
    const validator = {
      activationEpoch: 1,
      exitEpoch: 101010101101010,
      slashed: false,
    } as phase0.Validator;
    const currentEpoch = 1;
    const status = getValidatorStatus(validator, 32e9, currentEpoch);
    expect(status).toBe("active_exiting");
  });
  it("should return EXITED_SLASHED", () => {
    const validator = {
      exitEpoch: 1,
      withdrawableEpoch: 3,
      slashed: true,
    } as phase0.Validator;
    const currentEpoch = 2;
    const status = getValidatorStatus(validator, 32e9, currentEpoch);
    expect(status).toBe("exited_slashed");
  });
  it("should return EXITED_UNSLASHED", () => {
    const validator = {
      exitEpoch: 1,
      withdrawableEpoch: 3,
      slashed: false,
    } as phase0.Validator;
    const currentEpoch = 2;
    const status = getValidatorStatus(validator, 32e9, currentEpoch);
    expect(status).toBe("exited_unslashed");
  });
  it("should return WITHDRAWAL_POSSIBLE", () => {
    const validator = {
      withdrawableEpoch: 1,
      effectiveBalance: 0,
    } as phase0.Validator;
    const currentEpoch = 1;
    const status = getValidatorStatus(validator, 1e9, currentEpoch);
    expect(status).toBe("withdrawal_possible");
  });
  it("should return WITHDRAWAL_DONE", () => {
    const validator = {
      withdrawableEpoch: 1,
      effectiveBalance: 32e9,
    } as phase0.Validator;
    const currentEpoch = 1;
    const status = getValidatorStatus(validator, 0, currentEpoch);
    expect(status).toBe("withdrawal_done");
  });
  it("should error", () => {
    const validator = {} as phase0.Validator;
    const currentEpoch = 0;
    try {
      getValidatorStatus(validator, 32e9, currentEpoch);
    } catch (error) {
      expect(error).toHaveProperty("message", "ValidatorStatus unknown");
    }
  });
});

describe("mapToGeneralStatus", () => {
  const groupMembers: Record<GeneralValidatorStatus, ValidatorStatus[]> = {
    active: ["active_ongoing", "active_exiting", "active_slashed"],
    pending: ["pending_initialized", "pending_queued"],
    exited: ["exited_unslashed", "exited_slashed"],
    withdrawal: ["withdrawal_possible", "withdrawal_done"],
  };

  for (const [group, members] of Object.entries(groupMembers) as [GeneralValidatorStatus, ValidatorStatus[]][]) {
    it(`maps "${group}" members to the group status`, () => {
      for (const member of members) {
        expect(mapToGeneralStatus(member), `${member} should map to ${group}`).toBe(group);
      }
    });
  }
});
