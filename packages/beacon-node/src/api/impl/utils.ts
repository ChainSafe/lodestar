import {SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import type {IBeaconChain} from "../../chain/index.js";
import {SyncState} from "../../sync/index.js";
import {ApiError, NodeIsSyncing} from "./errors.js";

/**
 * If the node is within this many epochs from the head, we declare it to be synced regardless of
 * the network sync state.
 *
 * This helps prevent attacks where nodes can convince us that we're syncing some non-existent
 * finalized head.
 *
 * TODO: Lighthouse uses 8 for the attack described above. However, 8 kills Lodestar since validators
 * can trigger regen to fast-forward head state 8 epochs to be immediately invalidated as sync sets
 * a new head. Then the checkpoint state cache grows unbounded with very different states (because
 * they are 8 epochs apart) and causes an OOM. Research a proper solution once regen and the state
 * caches are better.
 */
export const SYNC_TOLERANCE_EPOCHS = 1;

/**
 * Reject any request while the node is syncing or initializing. Used by validator duties and by beacon state
 * lookups whose regen could otherwise walk past the block-root window (`SLOTS_PER_HISTORICAL_ROOT`) and wedge the
 * node. A stalled node (network halt) keeps serving within that window so attached validators can restart the chain.
 * Throws {@link NodeIsSyncing} (503).
 */
export function notWhileSyncing(chain: IBeaconChain, syncState: SyncState): void {
  // Consider node synced before or close to genesis
  if (chain.clock.currentSlot < SLOTS_PER_EPOCH) {
    return;
  }

  switch (syncState) {
    case SyncState.SyncingFinalized:
    case SyncState.SyncingHead: {
      const currentSlot = chain.clock.currentSlot;
      const headSlot = chain.forkChoice.getHead().slot;
      if (currentSlot - headSlot > SYNC_TOLERANCE_EPOCHS * SLOTS_PER_EPOCH) {
        throw new NodeIsSyncing(`headSlot ${headSlot} currentSlot ${currentSlot}`);
      }

      return;
    }

    case SyncState.Synced:
      return;

    case SyncState.Stalled: {
      const currentSlot = chain.clock.currentSlot;
      const headSlot = chain.forkChoice.getHead().slot;
      // Regen also reads block roots of epoch starts before the head block (checkpoint state persistence)
      if (currentSlot - headSlot >= SLOTS_PER_HISTORICAL_ROOT - SLOTS_PER_EPOCH) {
        throw new NodeIsSyncing(`headSlot ${headSlot} currentSlot ${currentSlot}`);
      }

      return;
    }

    case SyncState.Initializing:
      throw new NodeIsSyncing("waiting for peers after a restart");
  }
}

/**
 * Ensures that the array contains unique values, and throws an ApiError
 * otherwise.
 * @param array - The array to check for uniqueness.
 * @param message - The message to put in the ApiError if the array contains
 * duplicates.
 */
export function assertUniqueItems(array: unknown[] | undefined, message: string): void {
  if (!array) {
    return;
  }

  // Single pass, arrays such as validator ids can contain thousands of items
  const seenItems = new Set<unknown>();
  const duplicateItems = new Set<unknown>();
  for (const item of array) {
    if (seenItems.has(item)) {
      duplicateItems.add(item);
    } else {
      seenItems.add(item);
    }
  }

  if (duplicateItems.size > 0) {
    throw new ApiError(400, `${message}: ${Array.from(duplicateItems).join(", ")}`);
  }
}
