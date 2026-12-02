import {describe, expect, it} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  FAR_FUTURE_EPOCH,
  ForkName,
  MAX_COMMITTEES_PER_SLOT_PQ,
  MAX_EFFECTIVE_BALANCE,
  SLOTS_PER_EPOCH,
  TARGET_COMMITTEE_SIZE,
} from "@lodestar/params";
import {Epoch, ssz} from "@lodestar/types";
import {createBeaconStateView} from "../../../src/stateView/stateViewFactory.js";
import {computeCommitteeCountPq} from "../../../src/util/epochShuffling.js";

describe("computeCommitteeCountPq", () => {
  it("holds each committee count of a rotating devnet for eight epochs", () => {
    const rotating = {X_MAX_COMMITTEE_COUNT_PER_SLOT: 4, X_COMMITTEE_COUNTS: [4, 2, 1]};
    for (const [epoch, count] of [
      [0, 4],
      [7, 4],
      [8, 2],
      [15, 2],
      [16, 1],
      [23, 1],
      [24, 4],
      [47, 1],
      [48, 4],
    ]) {
      expect(computeCommitteeCountPq(rotating, epoch, 0), `epoch ${epoch} without validators`).toBe(count);
      expect(computeCommitteeCountPq(rotating, epoch, 1_000_000), `epoch ${epoch}`).toBe(count);
    }
  });

  it("goes by the active validators up to the cap without a rotation", () => {
    const config = {X_MAX_COMMITTEE_COUNT_PER_SLOT: 2, X_COMMITTEE_COUNTS: []};
    const fillsOneCommittee = SLOTS_PER_EPOCH * TARGET_COMMITTEE_SIZE;
    expect(computeCommitteeCountPq(config, 8, 0)).toBe(1);
    expect(computeCommitteeCountPq(config, 8, 2 * fillsOneCommittee - 1)).toBe(1);
    expect(computeCommitteeCountPq(config, 8, 2 * fillsOneCommittee)).toBe(2);
    expect(computeCommitteeCountPq(config, 8, 100 * fillsOneCommittee)).toBe(2);
  });
});

describe("committees of a pq devnet that rotates its committee counts", () => {
  const genesisValidatorsRoot = new Uint8Array(32).fill(1);
  const validatorCount = MAX_COMMITTEES_PER_SLOT_PQ * SLOTS_PER_EPOCH * TARGET_COMMITTEE_SIZE + 3;
  const counts = [MAX_COMMITTEES_PER_SLOT_PQ, 2, 1];
  const config = createBeaconConfig(
    createChainForkConfig({...getConfig(ForkName.pq), X_COMMITTEE_COUNTS: counts}),
    genesisValidatorsRoot
  );

  function getStateBytes(epoch: Epoch): Uint8Array {
    const state = ssz.pq.BeaconState.defaultValue();
    state.slot = epoch * SLOTS_PER_EPOCH;
    state.genesisValidatorsRoot = genesisValidatorsRoot;
    state.fork = {previousVersion: config.GLOAS_FORK_VERSION, currentVersion: config.PQ_FORK_VERSION, epoch: 0};
    state.randaoMixes = state.randaoMixes.map((_, i) => new Uint8Array(32).fill(i % 251));
    for (let i = 0; i < validatorCount; i++) {
      const pubkey = new Uint8Array(32);
      new DataView(pubkey.buffer).setUint32(0, i + 1, true);
      state.validators.push({
        ...ssz.pq.Validator.defaultValue(),
        pubkey,
        effectiveBalance: MAX_EFFECTIVE_BALANCE,
        exitEpoch: FAR_FUTURE_EPOCH,
        withdrawableEpoch: FAR_FUTURE_EPOCH,
      });
      state.balances.push(MAX_EFFECTIVE_BALANCE);
      state.inactivityScores.push(0);
      state.previousEpochParticipation.push(0);
      state.currentEpochParticipation.push(0);
    }
    return ssz.pq.BeaconState.serialize(state);
  }

  // The last epoch of a stage looks ahead into the next, and the first looks back
  it.each([
    {epoch: 7, expected: [counts[0], counts[0], counts[1]]},
    {epoch: 8, expected: [counts[0], counts[1], counts[1]]},
    {epoch: 23, expected: [counts[2], counts[2], counts[0]]},
    {epoch: 24, expected: [counts[2], counts[0], counts[0]]},
  ])("are the same natively around epoch $epoch", ({epoch, expected}) => {
    pubkeyCache.ensureCapacity(validatorCount);
    const stateBytes = getStateBytes(epoch);
    const tree = createBeaconStateView({nativeStateTransition: false, config, stateBytes});
    const native = createBeaconStateView({nativeStateTransition: true, config, stateBytes});
    try {
      for (const [i, shufflingEpoch] of [epoch - 1, epoch, epoch + 1].entries()) {
        const shuffling = tree.getShufflingAtEpoch(shufflingEpoch);
        const nativeShuffling = native.getShufflingAtEpoch(shufflingEpoch);
        expect(shuffling.committeesPerSlot, `count of epoch ${shufflingEpoch}`).toBe(expected[i]);
        expect(nativeShuffling.committeesPerSlot, `native count of epoch ${shufflingEpoch}`).toBe(expected[i]);
        expect(native.getBeaconCommitteeCountPerSlot(shufflingEpoch)).toBe(expected[i]);
        expect(nativeShuffling.committees, `committees of epoch ${shufflingEpoch}`).toEqual(shuffling.committees);

        const members = shuffling.committees.flat().flatMap((committee) => Array.from(committee));
        expect(new Set(members).size, `members of epoch ${shufflingEpoch}`).toBe(validatorCount);
        for (const slotCommittees of shuffling.committees) {
          expect(slotCommittees).toHaveLength(expected[i]);
        }
      }
    } finally {
      native.release();
      tree.release();
    }
  });
});
