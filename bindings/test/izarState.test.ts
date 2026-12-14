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
      fork: {
        currentVersion: gloasConfig.IZAR_FORK_VERSION,
        epoch: 0,
        previousVersion: gloasConfig.HEZE_FORK_VERSION,
      },
      validatorVrfRoots: heze.validators.map((_, index) => new Uint8Array(36).fill(index + 1)),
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
    } finally {
      state.release();
    }
  });
});
