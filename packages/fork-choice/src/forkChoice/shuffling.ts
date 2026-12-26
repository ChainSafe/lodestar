import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {EpochShuffling, IBeaconStateView, computeEpochAtSlot, getSlotRangeCommittee} from "@lodestar/state-transition";
import {Epoch, Slot} from "@lodestar/types";
import {ForkChoiceShufflingGetter} from "./fastConfirmation/types.js";

export function getCachedShuffling(
  shufflingGetter: ForkChoiceShufflingGetter,
  state: IBeaconStateView,
  epoch: Epoch
): EpochShuffling | null {
  return shufflingGetter(epoch, state.getShufflingDecisionRoot(epoch));
}

/** The committees at `slot`. A cache hit returns the cached arrays themselves: read only */
export function getSlotCommittees(
  shufflingGetter: ForkChoiceShufflingGetter,
  state: IBeaconStateView,
  slot: Slot
): Uint32Array[] {
  const epoch = computeEpochAtSlot(slot);
  const shuffling = getCachedShuffling(shufflingGetter, state, epoch);
  if (shuffling !== null) {
    return shuffling.committees[slot % SLOTS_PER_EPOCH];
  }

  const committeeCount = state.getBeaconCommitteeCountPerSlot(epoch);
  const committees = new Array<Uint32Array>(committeeCount);
  for (let index = 0; index < committeeCount; index++) {
    committees[index] = state.getBeaconCommittee(slot, index);
  }
  return committees;
}

/**
 * Spec: get_slot_committee, the members of every committee at `slot` in committee order.
 * A cache hit is a read-only view into the cached shuffling; a miss copies the committees out of `state`.
 */
export function getSlotCommitteeMembers(
  shufflingGetter: ForkChoiceShufflingGetter,
  state: IBeaconStateView,
  slot: Slot
): Uint32Array {
  const epoch = computeEpochAtSlot(slot);
  const shuffling = getCachedShuffling(shufflingGetter, state, epoch);
  if (shuffling !== null) {
    return getSlotRangeCommittee(shuffling, slot, slot);
  }

  const committeeCount = state.getBeaconCommitteeCountPerSlot(epoch);
  let memberCount = 0;
  for (let index = 0; index < committeeCount; index++) {
    memberCount += state.getBeaconCommittee(slot, index).length;
  }
  const members = new Uint32Array(memberCount);
  let offset = 0;
  for (let index = 0; index < committeeCount; index++) {
    const committee = state.getBeaconCommittee(slot, index);
    members.set(committee, offset);
    offset += committee.length;
  }
  return members;
}

/** Validators active at `state.epoch`, ascending. A cache hit is a read-only view into the cached shuffling */
export function getActiveIndices(shufflingGetter: ForkChoiceShufflingGetter, state: IBeaconStateView): Uint32Array {
  return (
    getCachedShuffling(shufflingGetter, state, state.epoch)?.activeIndices ?? state.getCurrentShuffling().activeIndices
  );
}
