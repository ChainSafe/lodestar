import {
  GENESIS_EPOCH,
  MAX_COMMITTEES_PER_SLOT_PQ,
  MAX_VALIDATORS_PER_COMMITTEE,
  SLOTS_PER_EPOCH,
  TARGET_COMMITTEE_SIZE,
} from "@lodestar/params";
import {ChainConfig} from "../chainConfig/types.js";

type CommitteeCountsConfig = Pick<
  ChainConfig,
  "IZAR_FORK_EPOCH" | "X_MAX_COMMITTEE_COUNT_PER_SLOT" | "X_COMMITTEE_COUNTS"
>;

/**
 * Checks the committee counts of a pq devnet as far as its config alone allows
 *
 * https://github.com/ethereum/consensus-specs/blob/66f143ec87da07452e3059b0954584014043125e/specs/_features/pq/beacon-chain.md#experimental-committee-rotation
 */
export function validateCommitteeCounts(config: CommitteeCountsConfig): void {
  const maxCount = config.X_MAX_COMMITTEE_COUNT_PER_SLOT;
  if (!Number.isSafeInteger(maxCount) || maxCount < 1 || maxCount > MAX_COMMITTEES_PER_SLOT_PQ) {
    throw Error(
      `Invalid X_MAX_COMMITTEE_COUNT_PER_SLOT ${maxCount} must be between 1 and MAX_COMMITTEES_PER_SLOT_PQ ${MAX_COMMITTEES_PER_SLOT_PQ}`
    );
  }

  const counts = config.X_COMMITTEE_COUNTS;
  if (counts.length === 0) {
    return;
  }
  if (config.IZAR_FORK_EPOCH !== GENESIS_EPOCH) {
    throw Error(
      `Invalid X_COMMITTEE_COUNTS needs the Izar fork at genesis (IZAR_FORK_EPOCH ${GENESIS_EPOCH}), got ${config.IZAR_FORK_EPOCH}`
    );
  }

  const seen = new Set<number>();
  for (const [i, count] of counts.entries()) {
    if (!Number.isSafeInteger(count) || count < 1 || count > maxCount) {
      throw Error(
        `Invalid X_COMMITTEE_COUNTS[${i}] value ${count} must be between 1 and X_MAX_COMMITTEE_COUNT_PER_SLOT ${maxCount}`
      );
    }
    // A power of two has a single bit set, which subtracting one clears
    if ((count & (count - 1)) !== 0) {
      throw Error(`Invalid X_COMMITTEE_COUNTS[${i}] value ${count} must be a power of two`);
    }
    if (seen.has(count)) {
      throw Error(`Invalid X_COMMITTEE_COUNTS[${i}] value ${count} is repeated`);
    }
    seen.add(count);
  }
}

/**
 * Checks the committee counts of a pq devnet against the `activeValidatorCount` of its genesis: each has
 * to give committees neither empty nor above the size an aggregate can hold
 *
 * https://github.com/ethereum/consensus-specs/blob/66f143ec87da07452e3059b0954584014043125e/specs/_features/pq/beacon-chain.md#experimental-committee-rotation
 */
export function validateCommitteeCountsAtGenesis(config: CommitteeCountsConfig, activeValidatorCount: number): void {
  const validatorsPerSlot = Math.floor(activeValidatorCount / SLOTS_PER_EPOCH);
  const staticCount = Math.max(
    1,
    Math.min(config.X_MAX_COMMITTEE_COUNT_PER_SLOT, Math.floor(validatorsPerSlot / TARGET_COMMITTEE_SIZE))
  );

  for (const [i, count] of config.X_COMMITTEE_COUNTS.entries()) {
    const committeesPerEpoch = SLOTS_PER_EPOCH * count;
    if (count > staticCount || activeValidatorCount < committeesPerEpoch) {
      throw Error(
        `Invalid X_COMMITTEE_COUNTS[${i}] value ${count} for ${activeValidatorCount} active validators at genesis, which fill ${staticCount} committees per slot`
      );
    }
    const committeeSize = Math.ceil(activeValidatorCount / committeesPerEpoch);
    if (committeeSize > MAX_VALIDATORS_PER_COMMITTEE) {
      throw Error(
        `Invalid X_COMMITTEE_COUNTS[${i}] value ${count} for ${activeValidatorCount} active validators at genesis: committees of ${committeeSize} exceed MAX_VALIDATORS_PER_COMMITTEE ${MAX_VALIDATORS_PER_COMMITTEE}`
      );
    }
  }
}
