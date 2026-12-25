import {BuilderIndex, RootHex, Slot} from "@lodestar/types";
import {MapDef} from "@lodestar/utils";

/**
 * TODO GLOAS: Revisit this value and add rational for choosing it
 */
const SLOTS_RETAINED = 2;

export type SeenBuilderBids = {
  /** Number of valid bids seen */
  count: number;
  /**
   * The builder's bid limit. Bids for the same slot and parent root are validated against the same state,
   * so it is known without the state once a bid was valid
   */
  limit: number;
};

type SeenBranchBids = {
  /** Value of the highest valid bid, unset once all bids were dropped as their builders got banned */
  highestValue: number | undefined;
  byBuilder: Map<BuilderIndex, SeenBuilderBids>;
};

/**
 * Tracks the valid execution payload bids seen per (slot, parent block hash, parent block root), the highest
 * value and the bids of each builder. Bids are added to the ExecutionPayloadBidPool only after validation,
 * so the pool cannot be used for these checks.
 */
export class SeenExecutionPayloadBids {
  private readonly bidsByBranchBySlot = new MapDef<Slot, Map<string, SeenBranchBids>>(
    () => new Map<string, SeenBranchBids>()
  );
  private lowestPermissibleSlot: Slot = 0;

  get(
    slot: Slot,
    builderIndex: BuilderIndex,
    parentBlockHash: RootHex,
    parentBlockRoot: RootHex
  ): SeenBuilderBids | undefined {
    return this.bidsByBranchBySlot
      .get(slot)
      ?.get(branchKey(parentBlockHash, parentBlockRoot))
      ?.byBuilder.get(builderIndex);
  }

  getHighestValue(slot: Slot, parentBlockHash: RootHex, parentBlockRoot: RootHex): number | undefined {
    return this.bidsByBranchBySlot.get(slot)?.get(branchKey(parentBlockHash, parentBlockRoot))?.highestValue;
  }

  /** Lower the highest value after bids were removed from the pool as their builder got banned */
  setHighestValue(slot: Slot, parentBlockHash: RootHex, parentBlockRoot: RootHex, value: number | undefined): void {
    const branchBids = this.bidsByBranchBySlot.get(slot)?.get(branchKey(parentBlockHash, parentBlockRoot));
    if (branchBids !== undefined) {
      branchBids.highestValue = value;
    }
  }

  /** Record a valid bid, its value must be higher than any value seen for the same slot and parent */
  add(
    slot: Slot,
    builderIndex: BuilderIndex,
    parentBlockHash: RootHex,
    parentBlockRoot: RootHex,
    bidLimit: number,
    value: number
  ): void {
    if (slot < this.lowestPermissibleSlot) {
      throw Error(`slot ${slot} < lowestPermissibleSlot ${this.lowestPermissibleSlot}`);
    }
    const bidsByBranch = this.bidsByBranchBySlot.getOrDefault(slot);
    const key = branchKey(parentBlockHash, parentBlockRoot);
    const byBuilder = bidsByBranch.get(key)?.byBuilder ?? new Map<BuilderIndex, SeenBuilderBids>();
    byBuilder.set(builderIndex, {count: (byBuilder.get(builderIndex)?.count ?? 0) + 1, limit: bidLimit});
    bidsByBranch.set(key, {highestValue: value, byBuilder});
  }

  prune(currentSlot: Slot): void {
    this.lowestPermissibleSlot = Math.max(currentSlot - SLOTS_RETAINED, 0);
    for (const slot of this.bidsByBranchBySlot.keys()) {
      if (slot < this.lowestPermissibleSlot) {
        this.bidsByBranchBySlot.delete(slot);
      }
    }
  }
}

function branchKey(parentBlockHash: RootHex, parentBlockRoot: RootHex): string {
  return `${parentBlockHash}:${parentBlockRoot}`;
}
