import {describe, expect, it} from "vitest";
import {CompositeViewDU} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {phase0, ssz} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {generateState} from "../../../../src/testUtils/state.js";
import {getEffectiveBalancesFromStateBytes, loadValidator} from "../../../../src/util/loadState/loadValidator.js";
import {generateValidators} from "../../../utils/validator.js";

describe("loadValidator", () => {
  const validatorValue: phase0.Validator = {
    pubkey: Buffer.from(
      "0xb18e1737e1a1a76b8dff905ba7a4cb1ff5c526a4b7b0788188aade0488274c91e9c797e75f0f8452384ff53d44fad3df",
      "hex"
    ),
    withdrawalCredentials: Buffer.from("0x98d732925b0388ceb8b2b7efbe1163e4bc39082bb791940b2cda3837b0982c8d", "hex"),
    effectiveBalance: 32,
    slashed: false,
    activationEligibilityEpoch: 10,
    activationEpoch: 20,
    exitEpoch: 30,
    withdrawableEpoch: 40,
  };
  const validator = ssz.phase0.Validator.toViewDU(validatorValue);

  const testCases: {name: string; getValidator: () => CompositeViewDU<typeof ssz.phase0.Validator>}[] = [
    {
      name: "diff pubkey",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.pubkey = Buffer.alloc(1, 48);
        return newValidator;
      },
    },
    {
      name: "diff withdrawal credentials",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.withdrawalCredentials = Buffer.alloc(1, 32);
        return newValidator;
      },
    },
    {
      name: "diff effective balance",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.effectiveBalance = 100;
        return newValidator;
      },
    },
    {
      name: "diff slashed",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.slashed = true;
        return newValidator;
      },
    },
    {
      name: "diff activation eligibility epoch",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.activationEligibilityEpoch = 100;
        return newValidator;
      },
    },
    {
      name: "diff activation epoch",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.activationEpoch = 100;
        return newValidator;
      },
    },
    {
      name: "diff exit epoch",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.exitEpoch = 100;
        return newValidator;
      },
    },
    {
      name: "diff withdrawable epoch",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.withdrawableEpoch = 100;
        return newValidator;
      },
    },
    {
      name: "diff all",
      getValidator: () => {
        const newValidator = validator.clone();
        newValidator.pubkey = Buffer.alloc(1, 48);
        newValidator.withdrawalCredentials = Buffer.alloc(1, 32);
        newValidator.effectiveBalance = 100;
        newValidator.slashed = true;
        newValidator.activationEligibilityEpoch = 100;
        newValidator.activationEpoch = 100;
        newValidator.exitEpoch = 100;
        newValidator.withdrawableEpoch = 100;
        return newValidator;
      },
    },
    {
      name: "same validator",
      getValidator: () => validator.clone(),
    },
  ];

  it.each(testCases)("$name", ({getValidator}) => {
    const newValidator = getValidator();
    const newValidatorBytes = newValidator.serialize();
    const loadedValidator = loadValidator(validator, newValidatorBytes);
    expect(byteArrayEquals(loadedValidator.hashTreeRoot(), newValidator.hashTreeRoot())).toBe(true);
    expect(byteArrayEquals(loadedValidator.serialize(), newValidator.serialize())).toBe(true);
  });
});

describe("getEffectiveBalancesFromStateBytes", () => {
  const numValidators = 10;
  const balance = 32000000000;
  const validators = generateValidators(numValidators, {balance});
  const state = generateState({validators: validators});
  const stateBytes = state.serialize();

  it("should get the effective balance of a single validator", () => {
    const validatorIndices = [1];
    const effectiveBalances = getEffectiveBalancesFromStateBytes(config, stateBytes, validatorIndices);
    expect(effectiveBalances.length).toBe(1);
    expect(effectiveBalances[0]).toBe(balance);
  });

  it("should get the effective balances of multiple validators", () => {
    const validatorIndices = [1, 5, 9];
    const effectiveBalances = getEffectiveBalancesFromStateBytes(config, stateBytes, validatorIndices);
    expect(effectiveBalances.length).toBe(3);
    expect(effectiveBalances).toEqual(Array.from({length: validatorIndices.length}, () => balance));
  });

  it("should return 0 if validator index is out of range", () => {
    const validatorIndices = [1, numValidators];
    const effectiveBalances = getEffectiveBalancesFromStateBytes(config, stateBytes, validatorIndices);
    expect(effectiveBalances).toEqual([balance, 0]);
  });

  it("should get the effective balances of an Izar state", () => {
    const izarConfig = createChainForkConfig({
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: 0,
    });
    const izarState = ssz.izar.BeaconState.defaultValue();
    izarState.validators = [1, 2, 3].map((i) => ({
      ...ssz.izar.Validator.defaultValue(),
      effectiveBalance: i * balance,
    }));
    const izarStateBytes = ssz.izar.BeaconState.serialize(izarState);

    const effectiveBalances = getEffectiveBalancesFromStateBytes(izarConfig, izarStateBytes, [0, 2, 3]);
    expect(effectiveBalances).toEqual([balance, 3 * balance, 0]);
  });
});
