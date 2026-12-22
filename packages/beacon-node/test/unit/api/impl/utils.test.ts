import {describe, expect, it} from "vitest";
import {SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {ApiError} from "../../../../src/api/impl/errors.js";
import {assertUniqueItems, notWhileSyncing} from "../../../../src/api/impl/utils.js";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {SyncState} from "../../../../src/sync/index.js";

describe("api / impl / utils", () => {
  describe("assertUniqueItems", () => {
    it("should not throw for undefined input", () => {
      expect(() => assertUniqueItems(undefined, "test message")).not.toThrow();
    });

    it("should not throw for empty array", () => {
      expect(() => assertUniqueItems([], "test message")).not.toThrow();
    });

    it("should not throw for array with unique values", () => {
      expect(() => assertUniqueItems([1, 2, 3], "test message")).not.toThrow();
      expect(() => assertUniqueItems(["a", "b", "c"], "test message")).not.toThrow();
      expect(() => assertUniqueItems([true, false], "test message")).not.toThrow();
    });

    it("should throw ApiError if array contains duplicate values", () => {
      expect(() => assertUniqueItems([1, 2, 1], "Duplicate values found")).toThrowError(ApiError);
    });

    it("should throw if array contains duplicate values and list duplicates", () => {
      const errorMessage = "Duplicate values found";
      const errorMessageFn = (duplicateItems: unknown[]) => `${errorMessage}: ${duplicateItems.join(", ")}`;

      expect(() => assertUniqueItems([1, 2, 1], errorMessage)).toThrow(errorMessageFn([1]));
      expect(() => assertUniqueItems([1, 2, 1, 2], errorMessage)).toThrow(errorMessageFn([1, 2]));
      expect(() => assertUniqueItems(["a", "b", "a"], errorMessage)).toThrow(errorMessageFn(["a"]));
      expect(() => assertUniqueItems([true, true], errorMessage)).toThrow(errorMessageFn([true]));
    });

    it("should list each duplicate once, in the order it repeats", () => {
      const errorMessage = "Duplicate values found";
      expect(() => assertUniqueItems([3, 1, 2, 1, 3, 1, 3], errorMessage), "numeric ids").toThrow(
        new ApiError(400, `${errorMessage}: 1, 3`)
      );
      expect(() => assertUniqueItems(["0xab", "0xcd", "0xcd", "0xab"], errorMessage), "hex ids").toThrow(
        new ApiError(400, `${errorMessage}: 0xcd, 0xab`)
      );
    });
  });

  describe("notWhileSyncing", () => {
    const currentSlot = SLOTS_PER_HISTORICAL_ROOT + 10 * SLOTS_PER_EPOCH;
    const stalledServeWindow = SLOTS_PER_HISTORICAL_ROOT - SLOTS_PER_EPOCH;
    const chainWithHead = (headSlot: number, clockSlot = currentSlot): IBeaconChain =>
      ({clock: {currentSlot: clockSlot}, forkChoice: {getHead: () => ({slot: headSlot})}}) as unknown as IBeaconChain;

    const testCases: {state: SyncState; headSlot: number; error?: string}[] = [
      {state: SyncState.Synced, headSlot: currentSlot},
      {state: SyncState.SyncingHead, headSlot: currentSlot - SLOTS_PER_EPOCH},
      {
        state: SyncState.SyncingHead,
        headSlot: currentSlot - SLOTS_PER_EPOCH - 1,
        error: `Node is syncing - headSlot ${currentSlot - SLOTS_PER_EPOCH - 1} currentSlot ${currentSlot}`,
      },
      {state: SyncState.SyncingFinalized, headSlot: currentSlot - SLOTS_PER_EPOCH},
      {
        state: SyncState.SyncingFinalized,
        headSlot: currentSlot - SLOTS_PER_EPOCH - 1,
        error: `Node is syncing - headSlot ${currentSlot - SLOTS_PER_EPOCH - 1} currentSlot ${currentSlot}`,
      },
      {state: SyncState.Stalled, headSlot: currentSlot - stalledServeWindow + 1},
      {
        state: SyncState.Stalled,
        headSlot: currentSlot - stalledServeWindow,
        error: `Node is syncing - headSlot ${currentSlot - stalledServeWindow} currentSlot ${currentSlot}`,
      },
      {
        state: SyncState.Initializing,
        headSlot: currentSlot,
        error: "Node is syncing - waiting for peers after a restart",
      },
    ];

    it.each(testCases)("$state with head at $headSlot", ({state, headSlot, error}) => {
      const run = (): void => notWhileSyncing(chainWithHead(headSlot), state);
      if (error) {
        expect(run).toThrow(error);
      } else {
        expect(run).not.toThrow();
      }
    });

    it("serves an initializing node before the end of the first epoch", () => {
      expect(() => notWhileSyncing(chainWithHead(0, SLOTS_PER_EPOCH - 1), SyncState.Initializing)).not.toThrow();
    });
  });
});
