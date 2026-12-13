import {CheckpointWithHex} from "@lodestar/fork-choice";
import {EffectiveBalanceIncrements, IBeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {CheckpointStateCache} from "./stateCache/types.js";

/** The number of validator balance sets that are cached within `CheckpointBalancesCache`. */
const MAX_BALANCE_CACHE_SIZE = 4;

type BalancesCacheItem = {
  rootHex: RootHex;
  epoch: Epoch;
  /** Effective balances with inactive and slashed validators zeroed, used by fork choice */
  balances: EffectiveBalanceIncrements;
  /** Effective balances of all validators, including inactive and slashed, used by validator custody */
  allBalances: EffectiveBalanceIncrements;
};

/**
 * Cache EffectiveBalanceIncrements of checkpoint blocks
 */
export class CheckpointBalancesCache {
  private readonly items: BalancesCacheItem[] = [];

  constructor(private readonly checkpointStateCache: Pick<CheckpointStateCache, "get">) {}

  /**
   * Inspect the given `state` and determine the root of the block at the first slot of
   * `state.current_epoch`. If there is not already some entry for the given block root, then
   * add the effective balances of the checkpoint state to the cache.
   */
  processState(blockRootHex: RootHex, state: IBeaconStateView): void {
    const epoch = state.epoch;
    const epochBoundarySlot = computeStartSlotAtEpoch(epoch);
    const isEpochBoundaryBlock = epochBoundarySlot === state.slot;
    const epochBoundaryRoot = isEpochBoundaryBlock
      ? blockRootHex
      : toRootHex(state.getBlockRootAtSlot(epochBoundarySlot));

    const index = this.items.findIndex((item) => item.epoch === epoch && item.rootHex === epochBoundaryRoot);
    if (index !== -1) {
      return;
    }

    const checkpointState = isEpochBoundaryBlock
      ? state
      : this.checkpointStateCache.get({epoch, rootHex: epochBoundaryRoot});
    if (checkpointState === null) {
      return;
    }

    if (this.items.length === MAX_BALANCE_CACHE_SIZE) {
      this.items.shift();
    }
    // expect to reach this once per epoch
    this.items.push({
      epoch,
      rootHex: epochBoundaryRoot,
      balances: checkpointState.getEffectiveBalanceIncrementsZeroInactive(),
      // Copy since the array may be shared with other states and be longer than the validator count
      allBalances: checkpointState.effectiveBalanceIncrements.slice(0, checkpointState.validatorCount),
    });
  }

  /**
   * Effective balances of the checkpoint state with inactive and slashed validators as 0, used by fork choice
   */
  get(checkpoint: CheckpointWithHex): EffectiveBalanceIncrements | undefined {
    const {rootHex, epoch} = checkpoint;
    return this.items.find((item) => item.epoch === epoch && item.rootHex === rootHex)?.balances;
  }

  /**
   * Effective balances of all validators in the checkpoint state, including inactive and slashed validators,
   * used by validator custody
   */
  getAll(checkpoint: CheckpointWithHex): EffectiveBalanceIncrements | undefined {
    const {rootHex, epoch} = checkpoint;
    return this.items.find((item) => item.epoch === epoch && item.rootHex === rootHex)?.allBalances;
  }
}
