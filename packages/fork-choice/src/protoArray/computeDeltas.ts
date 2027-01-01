import {EffectiveBalanceIncrements} from "@lodestar/state-transition";
import {ValidatorIndex} from "@lodestar/types";
import {ProtoArrayError, ProtoArrayErrorCode} from "./errors.js";
import {NULL_VOTE_INDEX, VoteIndex} from "./interface.js";

// reuse arrays to avoid memory reallocation and gc
const attestationDeltas = new Array<number>();

export type DeltasResult = {
  attestationDeltas: number[];
  equivocatingValidators: number;
  // inactive validators before beacon node started
  oldInactiveValidators: number;
  // new inactive validators after beacon node started
  newInactiveValidators: number;
  // below is for active validators
  unchangedVoteValidators: number;
  newVoteValidators: number;
  /** Whether every validator was visited, the counts above only cover visited validators */
  isFullPass: boolean;
};

/**
 * Returns a list of `attestationDeltas`, where there is one delta for each of the indices in `indices`
 *
 * The attestationDeltas are formed by a change between `oldBalances` and `newBalances`, and/or a change of vote in `votes`.
 *
 * `changedVotes` limits the pass to the validators whose bit is set (bit `i & 31` of word `i >>> 5`). It must
 * cover every validator whose `voteNextIndices` entry changed or who became equivocating since the previous
 * call. It is ignored when `newBalances !== oldBalances`, so balance arrays must never be mutated in place.
 *
 * ## Errors
 *
 * - If a value in `indices` is greater to or equal to `indices.length`.
 */
export function computeDeltas(
  numProtoNodes: number,
  voteCurrentIndices: VoteIndex[],
  voteNextIndices: VoteIndex[],
  oldBalances: EffectiveBalanceIncrements,
  newBalances: EffectiveBalanceIncrements,
  equivocatingIndices: Set<ValidatorIndex>,
  changedVotes: Uint32Array | null = null
): DeltasResult {
  if (voteCurrentIndices.length !== voteNextIndices.length) {
    throw new Error(
      `voteCurrentIndices and voteNextIndices must have the same length: ${voteCurrentIndices.length} !== ${voteNextIndices.length}`
    );
  }

  if (numProtoNodes >= NULL_VOTE_INDEX) {
    // this never happen in practice, but we check to be safe
    throw new Error(`numProtoNodes must be less than NULL_VOTE_INDEX: ${numProtoNodes} >= ${NULL_VOTE_INDEX}`);
  }

  attestationDeltas.length = numProtoNodes;
  attestationDeltas.fill(0);

  // avoid creating new variables in the loop to potentially reduce GC pressure
  let oldBalance: number, newBalance: number;
  let currentIndex: VoteIndex, nextIndex: VoteIndex;
  // Without a vote or balance change the full pass leaves every other validator untouched
  const changed = newBalances === oldBalances ? changedVotes : null;
  // sort equivocating indices to avoid Set.has() in the loop
  const equivocatingArray = Array.from(equivocatingIndices).sort((a, b) => a - b);
  // A number past the last equivocator, comparing against undefined slows down the loop
  equivocatingArray.push(Number.MAX_SAFE_INTEGER);
  let equivocatingIndex = 0;
  let equivocatingValidatorIndex = equivocatingArray[equivocatingIndex];

  const equivocatingValidators = equivocatingIndices.size;
  let oldInactiveValidators = 0;
  let newInactiveValidators = 0;
  let unchangedVoteValidators = 0;
  let newVoteValidators = 0;

  for (
    let vIndex = changed === null ? 0 : nextSetBit(changed, 0);
    vIndex < voteNextIndices.length;
    vIndex = changed === null ? vIndex + 1 : nextSetBit(changed, vIndex + 1)
  ) {
    // Visiting only the changed validators skips indices, move the cursor past skipped equivocators
    while (equivocatingValidatorIndex < vIndex) {
      equivocatingIndex++;
      equivocatingValidatorIndex = equivocatingArray[equivocatingIndex];
    }
    currentIndex = voteCurrentIndices[vIndex];
    nextIndex = voteNextIndices[vIndex];

    // This equivocator check MUST be the first branch in the loop body.
    // Handle equivocating (attester-slashed) validators before the no-live-vote check so the sorted
    // cursor always advances; a jammed cursor would skip the discount for higher-index equivocators.
    if (vIndex === equivocatingValidatorIndex) {
      // this function could be called multiple times but we only want to process slashing validator for 1 time
      if (currentIndex !== NULL_VOTE_INDEX) {
        if (currentIndex >= numProtoNodes) {
          throw new ProtoArrayError({
            code: ProtoArrayErrorCode.INVALID_NODE_DELTA,
            index: currentIndex,
          });
        }
        oldBalance = oldBalances[vIndex] ?? 0;
        attestationDeltas[currentIndex] -= oldBalance;
      }
      voteCurrentIndices[vIndex] = NULL_VOTE_INDEX;
      equivocatingIndex++;
      equivocatingValidatorIndex = equivocatingArray[equivocatingIndex];
      continue;
    }

    // There is no need to create a score change if the validator has never voted or both of their
    // votes are for the zero hash (genesis block)
    if (currentIndex === NULL_VOTE_INDEX && nextIndex === NULL_VOTE_INDEX) {
      oldInactiveValidators++;
      continue;
    }

    // IF the validator was not included in the _old_ balances (i.e. it did not exist yet)
    // then say its balance was 0
    oldBalance = oldBalances[vIndex] ?? 0;

    // If the validator's vote is not known in the _new_ balances, then use a balance of zero.
    //
    // It is possible that there was a vote for an unknown validator if we change our justified
    // state to a new state with a higher epoch that is on a different fork because that fork may have
    // on-boarded fewer validators than the prior fork.
    newBalance = newBalances === oldBalances ? oldBalance : (newBalances[vIndex] ?? 0);

    if (oldBalance === 0 && newBalance === 0) {
      newInactiveValidators++;
      continue;
    }

    // Deduct old balance from current index, add new balance to next index
    // currentIndex and nextIndex already point to the correct node variants
    // Note: If a validator changes from EMPTY to FULL variant of the same block, indexChanged will be true
    if (currentIndex !== nextIndex || oldBalance !== newBalance) {
      // We ignore the vote if it is not known in `indices .
      // We assume that it is outside of our tree (ie: pre-finalization) and therefore not interesting
      if (currentIndex !== NULL_VOTE_INDEX) {
        if (currentIndex >= numProtoNodes) {
          throw new ProtoArrayError({
            code: ProtoArrayErrorCode.INVALID_NODE_DELTA,
            index: currentIndex,
          });
        }

        attestationDeltas[currentIndex] -= oldBalance;
      }

      // We ignore the vote if it is not known in `indices .
      // We assume that it is outside of our tree (ie: pre-finalization) and therefore not interesting
      if (nextIndex !== NULL_VOTE_INDEX) {
        if (nextIndex >= numProtoNodes) {
          throw new ProtoArrayError({
            code: ProtoArrayErrorCode.INVALID_NODE_DELTA,
            index: nextIndex,
          });
        }

        attestationDeltas[nextIndex] += newBalance;
      }
      voteCurrentIndices[vIndex] = nextIndex;
      newVoteValidators++;
    } else {
      unchangedVoteValidators++;
    }
  } // end validator loop

  if (attestationDeltas.length !== numProtoNodes) {
    // attestationDeltas array could be growed in the loop, especially if we mistakenly set the [NULL_VOTE_INDEX] to it , just to be safe
    throw new Error(`attestationDeltas length mismatch: expected ${numProtoNodes}, got ${attestationDeltas.length}`);
  }

  return {
    attestationDeltas,
    equivocatingValidators,
    oldInactiveValidators,
    newInactiveValidators,
    unchangedVoteValidators,
    newVoteValidators,
    isFullPass: changed === null,
  };
}

/** Index of the first set bit at or after `from`, or `Number.MAX_SAFE_INTEGER` if there is none */
function nextSetBit(bits: Uint32Array, from: number): number {
  let word = from >>> 5;
  if (word >= bits.length) {
    return Number.MAX_SAFE_INTEGER;
  }
  let value = bits[word] & (-1 << (from & 31));
  while (value === 0) {
    word++;
    if (word >= bits.length) {
      return Number.MAX_SAFE_INTEGER;
    }
    value = bits[word];
  }
  return (word << 5) + 31 - Math.clz32(value & -value);
}
