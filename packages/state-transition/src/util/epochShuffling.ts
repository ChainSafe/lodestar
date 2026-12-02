import {BeaconConfig, ChainConfig} from "@lodestar/config";
import {unshuffleList} from "@lodestar/native/shuffle";
import {
  DOMAIN_BEACON_ATTESTER,
  GENESIS_SLOT,
  MAX_COMMITTEES_PER_SLOT,
  SHUFFLE_ROUND_COUNT,
  SLOTS_PER_EPOCH,
  TARGET_COMMITTEE_SIZE,
} from "@lodestar/params";
import {Epoch, RootHex, ValidatorIndex, ssz} from "@lodestar/types";
import {intDiv, toRootHex} from "@lodestar/utils";
import {BeaconStateAllForks} from "../types.js";
import {getBlockRootAtSlot} from "./blockRoot.js";
import {computeAnchorCheckpoint} from "./computeAnchorCheckpoint.js";
import {computeStartSlotAtEpoch} from "./epoch.js";
import {getSeed} from "./seed.js";

/**
 * Readonly interface for EpochShuffling.
 */
export type ReadonlyEpochShuffling = {
  readonly epoch: Epoch;
  readonly committees: Readonly<ValidatorIndex[][][]>;
};

export type EpochShuffling = {
  /**
   * Epoch being shuffled
   */
  epoch: Epoch;

  /**
   * Non-shuffled active validator indices
   */
  activeIndices: Uint32Array;

  /**
   * The active validator indices, shuffled into their committee
   */
  shuffling: Uint32Array;

  /**
   * List of list of committees Committees
   *
   * Committees by index, by slot
   *
   * Note: With a high amount of shards, or low amount of validators,
   * some shards may not have a committee this epoch
   */
  committees: Uint32Array[][];

  /**
   * Committees per slot, for fast attestation verification
   */
  committeesPerSlot: number;

  /**
   * Native committee aggregate pubkeys of this shuffling, set once `computeCommitteePubkeys()` resolves
   */
  committeePubkeysId?: number;
};

export function computeCommitteeCount(
  activeValidatorCount: number,
  maxCommitteesPerSlot = MAX_COMMITTEES_PER_SLOT
): number {
  const validatorsPerSlot = intDiv(activeValidatorCount, SLOTS_PER_EPOCH);
  const committeesPerSlot = intDiv(validatorsPerSlot, TARGET_COMMITTEE_SIZE);
  return Math.max(1, Math.min(maxCommitteesPerSlot, committeesPerSlot));
}

/** A pq devnet that rotates its committee counts holds each of them for this many epochs */
const X_COMMITTEE_COUNT_EPOCHS = 8;

/**
 * The number of committees of each slot of the pq epoch `epoch`, which has `activeValidatorCount` active
 * validators. A devnet that rotates its committee counts takes it from the epoch alone.
 *
 * https://github.com/ethereum/consensus-specs/blob/66f143ec87da07452e3059b0954584014043125e/specs/_features/pq/beacon-chain.md#modified-get_committee_count_per_slot
 */
export function computeCommitteeCountPq(
  config: Pick<ChainConfig, "X_MAX_COMMITTEE_COUNT_PER_SLOT" | "X_COMMITTEE_COUNTS">,
  epoch: Epoch,
  activeValidatorCount: number
): number {
  const counts = config.X_COMMITTEE_COUNTS;
  if (counts.length > 0) {
    return counts[intDiv(epoch, X_COMMITTEE_COUNT_EPOCHS) % counts.length];
  }
  return computeCommitteeCount(activeValidatorCount, config.X_MAX_COMMITTEE_COUNT_PER_SLOT);
}

function buildCommitteesFromShuffling(shuffling: Uint32Array, committeesPerSlot: number): Uint32Array[][] {
  const activeValidatorCount = shuffling.length;
  const committeeCount = committeesPerSlot * SLOTS_PER_EPOCH;

  const committees = new Array<Uint32Array[]>(SLOTS_PER_EPOCH);
  for (let slot = 0; slot < SLOTS_PER_EPOCH; slot++) {
    const slotCommittees = new Array<Uint32Array>(committeesPerSlot);

    for (let committeeIndex = 0; committeeIndex < committeesPerSlot; committeeIndex++) {
      const index = slot * committeesPerSlot + committeeIndex;
      const startOffset = Math.floor((activeValidatorCount * index) / committeeCount);
      const endOffset = Math.floor((activeValidatorCount * (index + 1)) / committeeCount);
      if (!(startOffset <= endOffset)) {
        throw new Error(`Invalid offsets: start ${startOffset} must be less than or equal end ${endOffset}`);
      }
      slotCommittees[committeeIndex] = shuffling.subarray(startOffset, endOffset);
    }

    committees[slot] = slotCommittees;
  }

  return committees;
}

export function computeEpochShuffling(
  config: ChainConfig,
  // TODO: (@matthewkeil) remove state/epoch and pass in seed to clean this up
  state: BeaconStateAllForks,
  activeIndices: Uint32Array,
  epoch: Epoch
): EpochShuffling {
  const seed = getSeed(state, epoch, DOMAIN_BEACON_ATTESTER);
  const shuffling = unshuffleList(activeIndices, seed, SHUFFLE_ROUND_COUNT);
  // From pq a slot has fewer, larger committees
  const isPq = (state.type as unknown) === ssz.pq.BeaconState;
  const committees = buildCommitteesFromShuffling(
    shuffling,
    isPq ? computeCommitteeCountPq(config, epoch, shuffling.length) : computeCommitteeCount(shuffling.length)
  );
  return {
    epoch,
    activeIndices,
    shuffling,
    committees,
    committeesPerSlot: committees[0].length,
  };
}

export function calculateDecisionRoot(state: BeaconStateAllForks, epoch: Epoch): RootHex {
  const pivotSlot = Math.max(GENESIS_SLOT, computeStartSlotAtEpoch(epoch - 1) - 1);
  return toRootHex(getBlockRootAtSlot(state, pivotSlot));
}

/**
 * Get the shuffling decision block root for the given epoch of given state
 *   - Special case close to genesis block, return the genesis block root
 *   - This is similar to forkchoice.getDependentRoot() function, otherwise we cannot get cached shuffing in attestation verification when syncing from genesis.
 */
export function calculateShufflingDecisionRoot(
  config: BeaconConfig,
  state: BeaconStateAllForks,
  epoch: Epoch
): RootHex {
  return state.slot > GENESIS_SLOT
    ? calculateDecisionRoot(state, epoch)
    : toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(computeAnchorCheckpoint(config, state).blockHeader));
}
