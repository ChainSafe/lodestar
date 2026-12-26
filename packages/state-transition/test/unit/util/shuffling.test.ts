import {describe, expect, it} from "vitest";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {generateState} from "../../../src/testUtils/state.js";
import {
  ShufflingErrorCode,
  computeEpochShuffling,
  computeStartSlotAtEpoch,
  getSlotRangeCommittee,
} from "../../../src/util/index.js";

describe("getSlotRangeCommittee", () => {
  const epoch = 2;
  const startSlot = computeStartSlotAtEpoch(epoch);
  const validatorCount = 1001;
  const state = generateState({slot: startSlot});
  const shuffling = computeEpochShuffling(
    state,
    Uint32Array.from({length: validatorCount}, (_, i) => i),
    epoch
  );
  const concat = (committees: Uint32Array[]): number[] => committees.flatMap((committee) => Array.from(committee));

  it("returns the committees of each slot as a view into the shuffling", () => {
    expect(validatorCount % (shuffling.committeesPerSlot * SLOTS_PER_EPOCH)).not.toBe(0);
    for (let i = 0; i < SLOTS_PER_EPOCH; i++) {
      const members = getSlotRangeCommittee(shuffling, startSlot + i, startSlot + i);
      expect(Array.from(members), `wrong members for slot index ${i}`).toEqual(concat(shuffling.committees[i]));
      expect(members.buffer).toBe(shuffling.shuffling.buffer);
    }
  });

  it("returns the concatenated committees of a multi-slot range", () => {
    for (const [from, to] of [
      [0, SLOTS_PER_EPOCH - 1],
      [1, 3],
      [SLOTS_PER_EPOCH - 2, SLOTS_PER_EPOCH - 1],
    ]) {
      const members = getSlotRangeCommittee(shuffling, startSlot + from, startSlot + to);
      expect(Array.from(members), `wrong members for slot indices ${from}..${to}`).toEqual(
        concat(shuffling.committees.slice(from, to + 1).flat())
      );
    }
  });

  it("rejects a range outside the shuffling epoch or in reverse", () => {
    for (const [from, to] of [
      [startSlot - 1, startSlot],
      [startSlot, startSlot + SLOTS_PER_EPOCH],
      [startSlot + 1, startSlot],
    ]) {
      expect(() => getSlotRangeCommittee(shuffling, from, to)).toThrow(ShufflingErrorCode.SLOT_RANGE_OUT_OF_EPOCH);
    }
  });
});
