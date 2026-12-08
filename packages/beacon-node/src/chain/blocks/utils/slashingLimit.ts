import {IBeaconStateView, getAttesterSlashableIndices, isSlashableValidator} from "@lodestar/state-transition";
import {AttesterSlashing, BeaconBlockBody, RootHex, ValidatorIndex} from "@lodestar/types";
import {pruneSetToMax} from "@lodestar/utils";

export const MAX_VALIDATORS_SLASHED_PER_BLOCK = 512;

export class RejectedSlashingBlockRoots extends Set<RootHex> {
  override add(root: RootHex): this {
    super.add(root);
    pruneSetToMax(this, 1024);
    return this;
  }
}

export function exceedsAttesterSlashingLimit(slashing: AttesterSlashing): boolean {
  return (
    slashing.attestation1.attestingIndices.length > MAX_VALIDATORS_SLASHED_PER_BLOCK ||
    slashing.attestation2.attestingIndices.length > MAX_VALIDATORS_SLASHED_PER_BLOCK
  );
}

/** Fast upper bound before looking up overlapping or already slashed validators in the block's pre-state. */
export function mayExceedBlockSlashingLimit(body: BeaconBlockBody): boolean {
  let count = body.proposerSlashings.length;
  for (const {attestation1, attestation2} of body.attesterSlashings) {
    count += Math.min(attestation1.attestingIndices.length, attestation2.attestingIndices.length);
  }
  return count > MAX_VALIDATORS_SLASHED_PER_BLOCK;
}

/** The pre-state must be on the block's branch and in the block's epoch. */
export function exceedsBlockSlashingLimit(body: BeaconBlockBody, state: IBeaconStateView): boolean {
  const slashed = new Set<ValidatorIndex>(body.proposerSlashings.map((s) => s.signedHeader1.message.proposerIndex));
  if (slashed.size > MAX_VALIDATORS_SLASHED_PER_BLOCK) return true;
  const {validatorCount, epoch} = state;
  for (const slashing of body.attesterSlashings) {
    for (const index of getAttesterSlashableIndices(slashing)) {
      if (!slashed.has(index) && index < validatorCount && isSlashableValidator(state.getValidator(index), epoch)) {
        slashed.add(index);
        if (slashed.size > MAX_VALIDATORS_SLASHED_PER_BLOCK) return true;
      }
    }
  }
  return false;
}
