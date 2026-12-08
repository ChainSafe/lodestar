import {IBeaconStateView, getAttesterSlashableIndices, isSlashableValidator} from "@lodestar/state-transition";
import {AttesterSlashing, BeaconBlockBody, ValidatorIndex} from "@lodestar/types";

export const MAX_ATTESTERS_SLASHED_PER_BLOCK = 512;

export function exceedsAttesterSlashingLimit(slashing: AttesterSlashing): boolean {
  return (
    slashing.attestation1.attestingIndices.length > MAX_ATTESTERS_SLASHED_PER_BLOCK ||
    slashing.attestation2.attestingIndices.length > MAX_ATTESTERS_SLASHED_PER_BLOCK
  );
}

/** Fast upper bound before looking up overlapping or already slashed validators in the block's pre-state. */
export function mayExceedBlockSlashingLimit(body: BeaconBlockBody): boolean {
  let count = 0;
  for (const {attestation1, attestation2} of body.attesterSlashings) {
    count += Math.min(attestation1.attestingIndices.length, attestation2.attestingIndices.length);
  }
  return count > MAX_ATTESTERS_SLASHED_PER_BLOCK;
}

/** The pre-state must be on the block's branch and in the block's epoch. */
export function exceedsBlockSlashingLimit(body: BeaconBlockBody, state: IBeaconStateView): boolean {
  // The transition processes proposer slashings first, so those indices cannot be slashed again by an attester proof.
  const slashed = new Set<ValidatorIndex>(body.proposerSlashings.map((s) => s.signedHeader1.message.proposerIndex));
  let attestersSlashed = 0;
  const {validatorCount, epoch} = state;
  for (const slashing of body.attesterSlashings) {
    for (const index of getAttesterSlashableIndices(slashing)) {
      if (!slashed.has(index) && index < validatorCount && isSlashableValidator(state.getValidator(index), epoch)) {
        slashed.add(index);
        if (++attestersSlashed > MAX_ATTESTERS_SLASHED_PER_BLOCK) return true;
      }
    }
  }
  return false;
}
