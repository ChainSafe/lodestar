import {ssz} from "@lodestar/types";
import {describe, expect, it} from "vitest";
import bindings from "../src/index.js";
import {pubkeyCache} from "../src/pubkeys.js";
import {createGloasState, gloasConfig} from "./gloasFixture.js";

const pqConfig = {...gloasConfig, PQ_FORK_EPOCH: 0};

function createPqState() {
  const gloas = createGloasState();
  const state = ssz.pq.BeaconState.defaultValue();
  state.slot = gloas.slot;
  state.fork = {
    currentVersion: pqConfig.PQ_FORK_VERSION,
    epoch: 0,
    previousVersion: pqConfig.GLOAS_FORK_VERSION,
  };
  state.validators = gloas.validators.map(({pubkey: _pubkey, ...validator}, index) => ({
    ...validator,
    pubkey: new Uint8Array(32).fill(index + 1),
    vrfRoot: new Uint8Array(32).fill(0x80 + index),
  }));
  state.validators[3].slashed = true;
  state.validators[3].exitEpoch = 10;
  state.balances = gloas.balances;
  state.previousEpochParticipation = gloas.previousEpochParticipation;
  state.currentEpochParticipation = gloas.currentEpochParticipation;
  state.inactivityScores = gloas.inactivityScores;
  state.latestBlockHeader.slot = state.slot - 1;
  state.latestExecutionPayloadBid.builderIndex = Infinity;
  state.latestExecutionPayloadBid.slot = state.slot - 1;
  state.latestExecutionPayloadBid.blockHash.fill(3);
  state.builders = [
    {
      ...ssz.pq.Builder.defaultValue(),
      balance: 1_000_000_000,
      pubkey: new Uint8Array(32).fill(0x40),
      withdrawableEpoch: Infinity,
    },
  ];
  for (const committee of state.ptcWindow) {
    for (let i = 0; i < committee.length; i++) committee[i] = i % 3 === 0 ? 0 : 1;
  }
  state.aggregationCommitteeWindow = state.aggregationCommitteeWindow.map((_, position) => [
    [position % 16, (position + 1) % 16],
    [(position + 2) % 16],
  ]);
  return state;
}

function createNative(value = createPqState()) {
  pubkeyCache.ensureCapacity(value.validators.length);
  const config = new bindings.BeaconConfig(pqConfig, value.genesisValidatorsRoot);
  return bindings.BeaconStateView.createFromBytes(ssz.pq.BeaconState.serialize(value), config);
}

describe("pq native state view", () => {
  it("preserves the bytes and the root of a pq state", () => {
    const value = createPqState();
    const state = createNative(value);
    try {
      expect(state.forkName).toBe("pq");
      expect(Buffer.compare(state.serialize(), ssz.pq.BeaconState.serialize(value))).toBe(0);
      expect(state.hashTreeRoot()).toEqual(ssz.pq.BeaconState.hashTreeRoot(value));
      expect(state.isMergeTransitionComplete).toBe(true);
    } finally {
      state.release();
    }
  });

  it("reads validators with their leanXMSS public key and VRF root", () => {
    const value = createPqState();
    const state = createNative(value);
    try {
      expect(state.getValidator(2)).toEqual(value.validators[2]);
      expect(state.getAllValidators()).toEqual(value.validators);
      expect(state.getValidatorStatus(2)).toBe("active_ongoing");
      expect(state.getValidatorStatus(3)).toBe("active_slashed");
      const epoch = Math.floor(value.slot / (value.aggregationCommitteeWindow.length / 3));
      expect(state.getValidatorsByStatus(new Set(["active_slashed"]), epoch)).toEqual([value.validators[3]]);
      const increments = state.getEffectiveBalanceIncrementsZeroInactive();
      expect(increments[2]).toBe(32);
      expect(increments[3]).toBe(0);
    } finally {
      state.release();
    }
  });

  it("reads builders and aggregation committees", () => {
    const value = createPqState();
    const state = createNative(value);
    try {
      expect(state.getBuilder(0)).toEqual(value.builders[0]);
      expect(state.canBuilderCoverBid(0, 0)).toBe(true);
      expect(state.getPayloadTimelinessCommittee(value.slot)).toBeInstanceOf(Uint32Array);

      const slotsPerEpoch = value.aggregationCommitteeWindow.length / 3;
      const position = slotsPerEpoch + (value.slot % slotsPerEpoch);
      expect(Array.from(state.getAggregationCommittee(value.slot, 0))).toEqual(
        value.aggregationCommitteeWindow[position][0]
      );
      expect(Array.from(state.getAggregationCommittee(value.slot, 1))).toEqual(
        value.aggregationCommitteeWindow[position][1]
      );
      expect(Array.from(state.getAggregationCommittee(value.slot - slotsPerEpoch, 0))).toEqual(
        value.aggregationCommitteeWindow[position - slotsPerEpoch][0]
      );
      expect(() => state.getAggregationCommittee(value.slot, 2)).toThrow("CommitteeIndexOutOfRange");
      expect(() => state.getAggregationCommittee(value.slot - slotsPerEpoch * 2, 0)).toThrow("EpochOutOfRange");
      expect(() => state.getAggregationCommittee(value.slot + slotsPerEpoch * 2, 0)).toThrow("EpochOutOfRange");
    } finally {
      state.release();
    }
  });

  it("applies the parent payload with the requests of pq", () => {
    const state = createNative();
    try {
      const requests = ssz.pq.ExecutionRequests.defaultValue();
      const post = state.withParentPayloadApplied(ssz.pq.ExecutionRequests.serialize(requests));
      try {
        expect(post.forkName).toBe("pq");
      } finally {
        post.release();
      }
    } finally {
      state.release();
    }
  });

  it("refuses a pq signed block whose message is not behind a leanXMSS signature", () => {
    const state = createNative();
    try {
      const block = ssz.gloas.SignedBeaconBlock.defaultValue();
      block.message.slot = state.slot + 1;
      expect(() => state.stateTransition(ssz.gloas.SignedBeaconBlock.serialize(block), false)).toThrow(
        "InvalidSignedBlockBytes"
      );
    } finally {
      state.release();
    }
  });
});
