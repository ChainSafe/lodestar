import {ssz} from "@lodestar/types";
import {describe, expect, it} from "vitest";
import bindings from "../src/index.js";
import {pubkeyCache} from "../src/pubkeys.js";
import {createGloasState, gloasConfig} from "./gloasFixture.js";

function createNative() {
  const gloas = createGloasState();
  const {
    eth1Data: _eth1Data,
    eth1DataVotes: _eth1DataVotes,
    eth1DepositIndex: _eth1DepositIndex,
    depositRequestsStartIndex: _depositRequestsStartIndex,
    ...hezeBase
  } = gloas;
  const value = {
    ...hezeBase,
    builderPqRegistrations: [],
    fork: {
      currentVersion: gloasConfig.HEZE_FORK_VERSION,
      epoch: 0,
      previousVersion: gloasConfig.GLOAS_FORK_VERSION,
    },
    validatorPqRegistrations: [],
  };
  const bytes = ssz.heze.BeaconState.serialize(value);
  pubkeyCache.ensureCapacity(value.validators.length);
  const config = new bindings.BeaconConfig({...gloasConfig, HEZE_FORK_EPOCH: 0}, value.genesisValidatorsRoot);
  return {bytes, state: bindings.BeaconStateView.createFromBytes(bytes, config), value};
}

describe("Heze native state view", () => {
  it("preserves updated SSZ bytes, roots, bid and Gloas helpers", () => {
    const {value, bytes, state} = createNative();
    try {
      expect(state.forkName).toBe("heze");
      expect(state.forkSeq).toBe(8);
      expect(Buffer.compare(state.serialize(), bytes)).toBe(0);
      expect(state.hashTreeRoot()).toEqual(ssz.heze.BeaconState.hashTreeRoot(value));
      expect(Buffer.compare(ssz.heze.BeaconState.serialize(state.toValue()), bytes)).toBe(0);
      expect(state.latestExecutionPayloadBid).toEqual(value.latestExecutionPayloadBid);
      expect(state.latestBlockHash).toEqual(value.latestBlockHash);
      expect(state.getBuilder(0)).toEqual(value.builders[0]);
      expect(state.canBuilderCoverBid(0, 0)).toBe(true);
      expect(state.isMergeTransitionComplete).toBe(true);
      expect(state.isExecutionEnabled(ssz.heze.BeaconBlock.defaultValue())).toBe(true);
      expect(() => state.eth1Data).toThrow("InvalidAtFork");
      expect(state.getFinalizedRootProof()).toHaveLength(9);
      const slotsPerEpoch = value.builderPendingPayments.length / 2;
      expect(Array.from(state.getPayloadTimelinessCommittee(state.slot))).toEqual(
        value.ptcWindow[slotsPerEpoch + (state.slot % slotsPerEpoch)]
      );
      const cloned = state.processSlots(state.slot, {dontTransferCache: true});
      state.release();
      try {
        expect(cloned.hashTreeRoot()).toEqual(ssz.heze.BeaconState.hashTreeRoot(value));
      } finally {
        cloned.release();
      }
    } finally {
      state.release();
    }
  });

  it("applies parent payload requests including PQ registrations without changing the source", () => {
    const {value, state} = createNative();
    try {
      const requests = ssz.heze.ExecutionRequests.defaultValue();
      const pqData = new Uint8Array(ssz.heze.BuilderPQRegistration.fields.pqData.lengthBytes).fill(0x55);
      requests.builderPqRegistrations.push({
        builderPubkey: value.builders[0].pubkey,
        pqData,
        sourceAddress: value.builders[0].executionAddress,
      });
      const post = state.withParentPayloadApplied(ssz.heze.ExecutionRequests.serialize(requests));
      try {
        expect(post.forkName).toBe("heze");
        expect(post.latestBlockHash).toEqual(value.latestExecutionPayloadBid.blockHash);
        const postValue = ssz.heze.BeaconState.deserialize(post.serialize());
        expect(postValue.builderPqRegistrations).toEqual([{builderPubkey: value.builders[0].pubkey, pqData}]);
        expect(state.hashTreeRoot()).toEqual(ssz.heze.BeaconState.hashTreeRoot(value));
      } finally {
        post.release();
      }
    } finally {
      state.release();
    }
  });
});
