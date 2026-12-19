import {ATTESTING_SET_EPOCHS} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {describe, expect, it} from "vitest";
import bindings from "../src/index.js";
import {pubkeyCache} from "../src/pubkeys.js";
import {createGloasState, gloasConfig} from "./gloasFixture.js";

function createIzarState() {
  const gloas = createGloasState();
  const value = ssz.izar.BeaconState.defaultValue();
  const fields = value as unknown as Record<string, unknown>;
  const gloasFields = gloas as unknown as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key !== "validators" && key !== "builders" && key !== "ptcWindow" && key in gloasFields) {
      fields[key] = gloasFields[key];
    }
  }
  value.fork = {
    currentVersion: gloasConfig.IZAR_FORK_VERSION,
    epoch: 0,
    previousVersion: gloasConfig.HEZE_FORK_VERSION,
  };
  value.builders = gloas.builders.map((builder, i) => ({
    ...builder,
    pubkey: new Uint8Array(ssz.izar.Builder.fields.pubkey.lengthBytes).fill(0x80 + i),
  }));
  value.validators = gloas.validators.map(({pubkey: _pubkey, withdrawalCredentials, ...validator}, i) => ({
    ...validator,
    executionAddress: withdrawalCredentials.slice(12),
    maxEffectiveBalance: validator.effectiveBalance,
    pubkey: new Uint8Array(ssz.izar.Validator.fields.pubkey.lengthBytes).fill(i + 1),
    version: 0,
    vrfRoot: new Uint8Array(ssz.izar.Validator.fields.vrfRoot.lengthBytes),
  }));
  const indices = value.validators.map((_, i) => i);
  const epoch = computeEpochAtSlot(value.slot);
  for (let setEpoch = epoch - 1; setEpoch < epoch - 1 + ATTESTING_SET_EPOCHS; setEpoch++) {
    value.attestingSets[setEpoch % ATTESTING_SET_EPOCHS] = {
      core: indices,
      epoch: setEpoch,
      orbit: [],
      orbitCandidateCount: 0,
    };
  }
  return value;
}

describe("Izar native state view", () => {
  it("preserves SSZ bytes and roots", () => {
    const value = createIzarState();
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

      const xmssPubkey = value.validators[1].pubkey;
      expect(pubkeyCache.getXmssPubkey(1)).toEqual(xmssPubkey);
      expect(pubkeyCache.getIndex(new Uint8Array([...new Uint8Array(8), ...xmssPubkey]))).toBe(1);
    } finally {
      state.release();
    }
  });
});
