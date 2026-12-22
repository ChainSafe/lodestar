import {BuilderIndex, Slot, gloas} from "@lodestar/types";
import {MapDef, toRootHex} from "@lodestar/utils";
import {InsertOutcome} from "./types.js";
import {pruneBySlot} from "./utils.js";

/**
 * TODO GLOAS: Revisit this value and add rational for choosing it
 */
const SLOTS_RETAINED = 2;

/**
 * Bids kept per slot and parent. Only the best one is selected, the others are fallbacks if its builder gets
 * banned. Bounds the pool, which else grows with the number of builders.
 */
const MAX_BIDS_PER_PARENT = 16;

type BlockRootHex = string;
type BlockHashHex = string;

export type PooledExecutionPayloadBid = {
  signedBid: gloas.SignedExecutionPayloadBid;
  /** Time in milliseconds from the slot start when the bid was received */
  receivedMs: number;
};

export type BidBranch = {slot: Slot; parentBlockRoot: BlockRootHex; parentBlockHash: BlockHashHex};

/**
 * Store the best signed execution payload bid of each builder per slot / (parent block root, parent block hash).
 * Keeping each builder's bid allows block production to fall back to the next best bid if a builder is banned.
 */
export class ExecutionPayloadBidPool {
  private readonly bidByBuilderByParentHashByParentRootBySlot = new MapDef<
    Slot,
    MapDef<BlockRootHex, MapDef<BlockHashHex, Map<BuilderIndex, PooledExecutionPayloadBid>>>
  >(
    () =>
      new MapDef<BlockRootHex, MapDef<BlockHashHex, Map<BuilderIndex, PooledExecutionPayloadBid>>>(
        () => new MapDef<BlockHashHex, Map<BuilderIndex, PooledExecutionPayloadBid>>(() => new Map())
      )
  );
  private lowestPermissibleSlot = 0;

  get size(): number {
    let count = 0;
    for (const byParentRoot of this.bidByBuilderByParentHashByParentRootBySlot.values()) {
      for (const byParentHash of byParentRoot.values()) {
        for (const byBuilder of byParentHash.values()) {
          count += byBuilder.size;
        }
      }
    }
    return count;
  }

  add(bid: gloas.SignedExecutionPayloadBid, receivedMs: number): InsertOutcome {
    const {slot, parentBlockRoot, parentBlockHash, builderIndex, value} = bid.message;
    const lowestPermissibleSlot = this.lowestPermissibleSlot;

    if (slot < lowestPermissibleSlot) {
      return InsertOutcome.Old;
    }

    const bidByBuilder = this.bidByBuilderByParentHashByParentRootBySlot
      .getOrDefault(slot)
      .getOrDefault(toRootHex(parentBlockRoot))
      .getOrDefault(toRootHex(parentBlockHash));
    const existing = bidByBuilder.get(builderIndex);

    if (existing) {
      const existingValue = existing.signedBid.message.value;
      if (value > existingValue) {
        bidByBuilder.set(builderIndex, {signedBid: bid, receivedMs});
        return InsertOutcome.NewData;
      }
      return value === existingValue ? InsertOutcome.AlreadyKnown : InsertOutcome.NotBetterThan;
    }

    bidByBuilder.set(builderIndex, {signedBid: bid, receivedMs});
    if (bidByBuilder.size > MAX_BIDS_PER_PARENT) {
      let lowestBuilder = builderIndex;
      let lowestValue = value;
      for (const [index, {signedBid}] of bidByBuilder) {
        if (signedBid.message.value < lowestValue) {
          lowestBuilder = index;
          lowestValue = signedBid.message.value;
        }
      }
      bidByBuilder.delete(lowestBuilder);
      if (lowestBuilder === builderIndex) {
        return InsertOutcome.NotBetterThan;
      }
    }
    return InsertOutcome.NewData;
  }

  /**
   * Return the highest-value signed bid matching slot, parent block hash, and parent block root from a builder
   * accepted by `isEligible`. Of bids with equal value the earliest received one is returned.
   */
  getBestBid(
    slot: Slot,
    parentBlockHash: BlockHashHex | null,
    parentBlockRoot: BlockRootHex,
    isEligible?: (builderIndex: BuilderIndex) => boolean
  ): PooledExecutionPayloadBid | null {
    if (parentBlockHash === null) return null;
    const bidByBuilder = this.bidByBuilderByParentHashByParentRootBySlot
      .get(slot)
      ?.get(parentBlockRoot)
      ?.get(parentBlockHash);
    if (bidByBuilder === undefined) return null;

    let bestBid: PooledExecutionPayloadBid | null = null;
    for (const [builderIndex, bid] of bidByBuilder) {
      if (isEligible !== undefined && !isEligible(builderIndex)) continue;
      if (
        bestBid === null ||
        bid.signedBid.message.value > bestBid.signedBid.message.value ||
        (bid.signedBid.message.value === bestBid.signedBid.message.value && bid.receivedMs < bestBid.receivedMs)
      ) {
        bestBid = bid;
      }
    }
    return bestBid;
  }

  /** Remove all bids of a builder, returns the branches it had bids for */
  removeBuilderBids(builderIndex: BuilderIndex): BidBranch[] {
    const branches: BidBranch[] = [];
    for (const [slot, byParentRoot] of this.bidByBuilderByParentHashByParentRootBySlot) {
      for (const [parentBlockRoot, byParentHash] of byParentRoot) {
        for (const [parentBlockHash, byBuilder] of byParentHash) {
          if (byBuilder.delete(builderIndex)) {
            branches.push({slot, parentBlockRoot, parentBlockHash});
          }
        }
      }
    }
    return branches;
  }

  prune(clockSlot: Slot): void {
    this.lowestPermissibleSlot = pruneBySlot(
      this.bidByBuilderByParentHashByParentRootBySlot,
      clockSlot,
      SLOTS_RETAINED
    );
  }
}
