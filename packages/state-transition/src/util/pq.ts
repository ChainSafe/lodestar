import {MIN_SEED_LOOKAHEAD, SLOTS_PER_EPOCH} from "@lodestar/params";
import {CommitteeIndex, Epoch, Slot, ssz} from "@lodestar/types";
import {computeEpochAtSlot} from "./epoch.js";

/** `aggregation_committee_window`: for each slot of the previous, current and next epochs, its aggregation committees */
export type AggregationCommitteeWindow = Uint32Array[][];

/** Windows read from serialized states, by state epoch and the decision root of its next epoch, which fix it */
const windowCache = new Map<string, AggregationCommitteeWindow>();
const WINDOW_CACHE_SIZE = 16;

/**
 * The `aggregation_committee_window` of a serialized Izar state. `key` names what fixes the window: the state's
 * epoch and the decision root of the epoch after it, the last block whose epoch transition wrote into it.
 */
export function getAggregationCommitteeWindowFromState(
  key: string,
  serializeState: () => Uint8Array
): AggregationCommitteeWindow {
  let window = windowCache.get(key);
  if (window !== undefined) return window;

  const stateBytes = serializeState();
  const stateType = ssz.izar.BeaconState;
  const fieldIndex = Object.keys(stateType.fields).indexOf("aggregationCommitteeWindow");
  if (fieldIndex < 0) throw Error("Izar BeaconState has no aggregationCommitteeWindow");
  const dataView = new DataView(stateBytes.buffer, stateBytes.byteOffset, stateBytes.byteLength);
  const range = stateType.getFieldRanges(dataView, 0, stateBytes.length)[fieldIndex];
  const value = ssz.izar.AggregationCommitteeWindow.deserialize(stateBytes.subarray(range.start, range.end));
  window = value.map((committees) => committees.map((committee) => Uint32Array.from(committee)));

  windowCache.set(key, window);
  if (windowCache.size > WINDOW_CACHE_SIZE) {
    const oldest = windowCache.keys().next().value;
    if (oldest !== undefined) windowCache.delete(oldest);
  }
  return window;
}

/**
 * `get_aggregation_committee`: the aggregators of the beacon committee at `slot` for `index`, of the window of a
 * state at `stateEpoch`
 *
 * https://github.com/ethereum/consensus-specs/blob/4aa9b2e5dcb4062f6314ec48a780c80ff5673287/specs/_features/pq/beacon-chain.md#new-get_aggregation_committee
 */
export function getAggregationCommitteeFromWindow(
  window: AggregationCommitteeWindow,
  stateEpoch: Epoch,
  slot: Slot,
  index: CommitteeIndex
): Uint32Array {
  const epoch = computeEpochAtSlot(slot);
  let position: number;
  if (epoch < stateEpoch) {
    if (epoch + 1 !== stateEpoch) {
      throw Error(`Aggregation committee of epoch ${epoch} is not in the window of a state at epoch ${stateEpoch}`);
    }
    position = slot % SLOTS_PER_EPOCH;
  } else {
    if (epoch > stateEpoch + MIN_SEED_LOOKAHEAD) {
      throw Error(`Aggregation committee of epoch ${epoch} is not in the window of a state at epoch ${stateEpoch}`);
    }
    position = (epoch - stateEpoch + 1) * SLOTS_PER_EPOCH + (slot % SLOTS_PER_EPOCH);
  }
  const committees = window[position];
  if (committees === undefined || index >= committees.length) {
    throw Error(`No aggregation committee at slot ${slot} for index ${index}`);
  }
  return committees[index];
}
