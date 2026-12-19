import {PTC_SIZE_IZAR} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {describe, expect, it} from "vitest";
import bindings from "../src/index.js";
import {pubkeyCache} from "../src/pubkeys.js";
import {createGloasState, gloasConfig} from "./gloasFixture.js";

describe("Izar native state view", () => {
  it("preserves SSZ bytes and roots", () => {
    const {
      eth1Data: _eth1Data,
      eth1DataVotes: _eth1DataVotes,
      eth1DepositIndex: _eth1DepositIndex,
      depositRequestsStartIndex: _depositRequestsStartIndex,
      ...heze
    } = createGloasState();
    const value = {
      ...heze,
      aggregationCommitteeWindow: ssz.izar.AggregationCommitteeWindow.defaultValue(),
      builderPreregistrations: [],
      builders: heze.builders.map((builder, index) => ({...builder, pubkey: new Uint8Array(40).fill(0x80 + index)})),
      fork: {
        currentVersion: gloasConfig.IZAR_FORK_VERSION,
        epoch: 0,
        previousVersion: gloasConfig.HEZE_FORK_VERSION,
      },
      // The PTCs of Izar have PTC_SIZE_IZAR members
      ptcWindow: heze.ptcWindow.map((committee) => committee.slice(0, PTC_SIZE_IZAR)),
      validatorPreregistrations: [],
      validators: heze.validators.map(({withdrawalCredentials, ...validator}, index) => ({
        ...validator,
        executionAddress: withdrawalCredentials.slice(12),
        maxEffectiveBalance: validator.effectiveBalance,
        pubkey: new Uint8Array(40).fill(index + 1),
        version: 0,
        vrfRoot: new Uint8Array(40).fill(0x40 + index),
      })),
    };
    const bytes = ssz.izar.BeaconState.serialize(value);
    pubkeyCache.ensureCapacity(value.validators.length);
    const config = new bindings.BeaconConfig(
      {...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0},
      value.genesisValidatorsRoot
    );
    const state = bindings.BeaconStateView.createFromBytes(bytes, config);
    try {
      expect(state.forkName).toBe("izar");
      expect(state.forkSeq).toBe(9);
      expect(Buffer.compare(state.serialize(), bytes)).toBe(0);
      expect(state.hashTreeRoot()).toEqual(ssz.izar.BeaconState.hashTreeRoot(value));
      expect(state.getAllValidators()).toEqual(value.validators);
      expect(state.getValidator(1)).toEqual(value.validators[1]);
      expect(state.getBuilder(0)).toEqual(value.builders[0]);
    } finally {
      state.release();
    }
  });
});
