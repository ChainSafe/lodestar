import {describe, expect, it, vi} from "vitest";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, computeEpochShuffling, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Slot, ssz} from "@lodestar/types";
import {getSlotCommitteeMembers, getSlotCommittees} from "../../../src/forkChoice/shuffling.js";

describe("getSlotCommitteeMembers", () => {
  const epoch = 1;
  const decisionRoot = "0x01";
  const shuffling = computeEpochShuffling(
    ssz.phase0.BeaconState.defaultViewDU(),
    Uint32Array.from({length: 101}, (_, i) => i),
    epoch
  );
  const state = {
    getShufflingDecisionRoot: () => decisionRoot,
    getBeaconCommitteeCountPerSlot: () => shuffling.committeesPerSlot,
    getBeaconCommittee: (slot: Slot, index: number) => shuffling.committees[slot % SLOTS_PER_EPOCH][index],
  } as unknown as IBeaconStateView;
  const hitGetter = (e: number, root: string) => (e === epoch && root === decisionRoot ? shuffling : null);
  const missGetter = () => null;

  it("returns the same members on a cache hit and a miss, the hit as a view into the cached shuffling", () => {
    for (let slot = computeStartSlotAtEpoch(epoch); slot < computeStartSlotAtEpoch(epoch + 1); slot++) {
      const hit = getSlotCommitteeMembers(hitGetter, state, slot);
      const miss = getSlotCommitteeMembers(missGetter, state, slot);
      expect(Array.from(hit), `wrong members for slot ${slot}`).toEqual(Array.from(miss));
      expect(hit.buffer).toBe(shuffling.shuffling.buffer);
      expect(miss.buffer).not.toBe(shuffling.shuffling.buffer);
    }
  });

  it("getSlotCommittees returns the cached committees on a hit and reads each state committee once on a miss", () => {
    const getBeaconCommittee = vi.spyOn(state, "getBeaconCommittee");
    for (let slot = computeStartSlotAtEpoch(epoch); slot < computeStartSlotAtEpoch(epoch + 1); slot++) {
      getBeaconCommittee.mockClear();
      expect(getSlotCommittees(hitGetter, state, slot), `wrong committees on a hit at slot ${slot}`).toBe(
        shuffling.committees[slot % SLOTS_PER_EPOCH]
      );
      expect(getBeaconCommittee).not.toHaveBeenCalled();

      const committees = getSlotCommittees(missGetter, state, slot);
      expect(getBeaconCommittee).toHaveBeenCalledTimes(shuffling.committeesPerSlot);
      for (let index = 0; index < shuffling.committeesPerSlot; index++) {
        expect(committees[index], `wrong committee ${index} on a miss at slot ${slot}`).toBe(
          getBeaconCommittee.mock.results[index].value
        );
      }
    }
    getBeaconCommittee.mockRestore();
  });
});
