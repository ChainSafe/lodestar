import {describe, expect, it} from "vitest";
import {MIN_SEED_LOOKAHEAD, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {
  AggregationCommitteeWindow,
  getAggregationCommitteeFromWindow,
  getAggregationCommitteeWindowFromState,
} from "../../../src/util/pq.js";

describe("util / pq", () => {
  // Position p of the window holds, for each committee c, the aggregators [p, c]
  const windowLength = (MIN_SEED_LOOKAHEAD + 2) * SLOTS_PER_EPOCH;
  const window: AggregationCommitteeWindow = Array.from({length: windowLength}, (_, position) =>
    Array.from({length: 2}, (_, committee) => Uint32Array.from([position, committee]))
  );

  describe("getAggregationCommitteeFromWindow", () => {
    const stateEpoch = 10;

    it("reads the previous, current and next epoch", () => {
      for (const [epoch, offset] of [
        [stateEpoch - 1, 0],
        [stateEpoch, SLOTS_PER_EPOCH],
        [stateEpoch + 1, 2 * SLOTS_PER_EPOCH],
      ]) {
        const slot = epoch * SLOTS_PER_EPOCH + 3;
        expect(Array.from(getAggregationCommitteeFromWindow(window, stateEpoch, slot, 1))).toEqual([offset + 3, 1]);
      }
    });

    it("throws outside the window", () => {
      expect(() =>
        getAggregationCommitteeFromWindow(window, stateEpoch, (stateEpoch - 2) * SLOTS_PER_EPOCH, 0)
      ).toThrow();
      expect(() =>
        getAggregationCommitteeFromWindow(window, stateEpoch, (stateEpoch + 2) * SLOTS_PER_EPOCH, 0)
      ).toThrow();
      expect(() => getAggregationCommitteeFromWindow(window, stateEpoch, stateEpoch * SLOTS_PER_EPOCH, 2)).toThrow();
    });
  });

  describe("getAggregationCommitteeWindowFromState", () => {
    it("reads the window from a serialized Izar state, once per key", () => {
      const state = ssz.izar.BeaconState.defaultValue();
      state.aggregationCommitteeWindow = window.map((committees) =>
        committees.map((committee) => Array.from(committee))
      );
      const stateBytes = ssz.izar.BeaconState.serialize(state);

      let serialized = 0;
      const serialize = (): Uint8Array => {
        serialized++;
        return stateBytes;
      };
      const read = getAggregationCommitteeWindowFromState("test:0x01", serialize);
      expect(read.map((committees) => committees.map((committee) => Array.from(committee)))).toEqual(
        state.aggregationCommitteeWindow
      );
      expect(getAggregationCommitteeWindowFromState("test:0x01", serialize)).toBe(read);
      expect(serialized).toBe(1);
    });
  });
});
