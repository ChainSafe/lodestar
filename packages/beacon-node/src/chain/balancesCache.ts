import {CheckpointWithHex} from "@lodestar/fork-choice";
import {EffectiveBalanceIncrements, IBeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";

/** The number of validator balance sets that are cached within `CheckpointBalancesCache`. */
const MAX_BALANCE_CACHE_SIZE = 4;

type BalancesCacheItem = {
  rootHex: RootHex;
  epoch: Epoch;
  /** Fork-choice view: inactive and slashed validators are zeroed. */
  balances: EffectiveBalanceIncrements;
  /**
   * Spec custody view: every validator's effective_balance, including inactive and slashed.
   * Only set when `processState` sees the exact epoch-boundary state, so a later deposit in a
   * descendant post-state cannot inflate the cached custody sum (see #10841 review).
   */
  balancesIncludingInactive?: EffectiveBalanceIncrements;
};

/**
 * Cache EffectiveBalanceIncrements of checkpoint blocks
 */
export class CheckpointBalancesCache {
  private readonly items: BalancesCacheItem[] = [];

  /**
   * Inspect the given `state` and determine the root of the block at the first slot of
   * `state.current_epoch`. If there is not already some entry for the given block root, then
   * add the effective balances from the `state` to the cache.
   */
  processState(blockRootHex: RootHex, state: IBeaconStateView): void {
    const epoch = state.epoch;
    const epochBoundarySlot = computeStartSlotAtEpoch(epoch);
    const atEpochBoundary = epochBoundarySlot === state.slot;
    const epochBoundaryRoot = atEpochBoundary
      ? blockRootHex
      : toRootHex(state.getBlockRootAtSlot(epochBoundarySlot));

    const index = this.items.findIndex((item) => item.epoch === epoch && item.rootHex === epochBoundaryRoot);
    if (index === -1) {
      if (this.items.length === MAX_BALANCE_CACHE_SIZE) {
        this.items.shift();
      }
      // expect to reach this once per epoch
      // Fork-choice keeps zero-inactive balances even from a descendant post-state.
      // Custody needs the checkpoint state's balances only: skip including-inactive when the
      // first cached state is past the epoch boundary (deposits may already have landed).
      const balancesIncludingInactive = atEpochBoundary
        ? (Uint16Array.prototype.slice.call(
            state.effectiveBalanceIncrements,
            0,
            state.validatorCount
          ) as EffectiveBalanceIncrements)
        : undefined;
      this.items.push({
        epoch,
        rootHex: epochBoundaryRoot,
        balances: state.getEffectiveBalanceIncrementsZeroInactive(),
        balancesIncludingInactive,
      });
    } else if (atEpochBoundary && this.items[index].balancesIncludingInactive === undefined) {
      // Boundary state arrived after a descendant filled the fork-choice cache entry.
      this.items[index].balancesIncludingInactive = Uint16Array.prototype.slice.call(
        state.effectiveBalanceIncrements,
        0,
        state.validatorCount
      ) as EffectiveBalanceIncrements;
    }
  }

  get(checkpoint: CheckpointWithHex): EffectiveBalanceIncrements | undefined {
    const {rootHex, epoch} = checkpoint;
    return this.items.find((item) => item.epoch === epoch && item.rootHex === rootHex)?.balances;
  }

  getIncludingInactive(checkpoint: CheckpointWithHex): EffectiveBalanceIncrements | undefined {
    const {rootHex, epoch} = checkpoint;
    return this.items.find((item) => item.epoch === epoch && item.rootHex === rootHex)?.balancesIncludingInactive;
  }
}
