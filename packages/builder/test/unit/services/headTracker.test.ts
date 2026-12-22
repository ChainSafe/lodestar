import {describe, expect, it} from "vitest";
import {getConfig} from "@lodestar/config/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import type {RootHex, Slot} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {HeadEvent, HeadTracker} from "../../../src/services/headTracker.js";

function root(value: number): RootHex {
  return toRootHex(Buffer.alloc(32, value));
}

function head(slot: Slot, block: number, currentEpochDependentRoot: number, nextEpochDependentRoot: number) {
  return {
    slot,
    block: root(block),
    state: root(100),
    payloadStatus: "full",
    epochTransition: slot % SLOTS_PER_EPOCH === 0,
    currentEpochDependentRoot: root(currentEpochDependentRoot),
    nextEpochDependentRoot: root(nextEpochDependentRoot),
    executionOptimistic: false,
  } satisfies HeadEvent["data"];
}

const config = getConfig(ForkName.gloas);

describe("HeadTracker", () => {
  it("returns slot and state root of the latest announced head", () => {
    const tracker = new HeadTracker(config);
    expect(tracker.getHead()).toBeNull();

    tracker.onHead(head(5, 1, 10, 11));
    expect(tracker.getHead()).toEqual({slot: 5, state: root(100)});

    // Reorg to a head at an earlier slot
    tracker.onHead(head(4, 2, 10, 11));
    expect(tracker.getHead()).toEqual({slot: 4, state: root(100)});
  });

  it("returns the dependent root for proposals in the epoch of the head and the one after", () => {
    const tracker = new HeadTracker(config);
    tracker.onHead(head(SLOTS_PER_EPOCH + 3, 1, 10, 11));

    expect(tracker.getDependentRoot(root(1), SLOTS_PER_EPOCH + 4)).toBe(root(10));
    expect(tracker.getDependentRoot(root(1), 2 * SLOTS_PER_EPOCH - 1)).toBe(root(10));
    expect(tracker.getDependentRoot(root(1), 2 * SLOTS_PER_EPOCH)).toBe(root(11));
    expect(tracker.getDependentRoot(root(1), 3 * SLOTS_PER_EPOCH)).toBe(root(1));
    expect(tracker.getDependentRoot(root(2), SLOTS_PER_EPOCH + 4)).toBeNull();
  });

  it("keeps the dependent roots of reorged heads", () => {
    const tracker = new HeadTracker(config);
    tracker.onHead(head(3, 1, 10, 11));
    tracker.onHead(head(3, 2, 12, 13));

    expect(tracker.getDependentRoot(root(1), 4)).toBe(root(10));
    expect(tracker.getDependentRoot(root(2), 4)).toBe(root(12));
  });

  it("prunes heads from before the previous epoch", () => {
    const tracker = new HeadTracker(config);
    tracker.onHead(head(SLOTS_PER_EPOCH - 1, 1, 10, 11));
    tracker.onHead(head(SLOTS_PER_EPOCH, 2, 12, 13));
    tracker.onHead(head(2 * SLOTS_PER_EPOCH, 3, 14, 15));

    expect(tracker.prune(2 * SLOTS_PER_EPOCH + 1)).toBe(1);
    expect(tracker.getDependentRoot(root(1), SLOTS_PER_EPOCH)).toBeNull();
    expect(tracker.getDependentRoot(root(2), 2 * SLOTS_PER_EPOCH + 1)).toBe(root(13));
    expect(tracker.getDependentRoot(root(3), 2 * SLOTS_PER_EPOCH + 1)).toBe(root(14));
    expect(tracker.prune(2 * SLOTS_PER_EPOCH + 1)).toBe(0);
  });

  it("returns the last block before the Izar upgrade for proposals in its epoch", () => {
    const izarForkEpoch = 2;
    const tracker = new HeadTracker(getConfig(ForkName.izar, izarForkEpoch));
    const upgradeSlot = izarForkEpoch * SLOTS_PER_EPOCH;
    tracker.onHead(head(upgradeSlot - SLOTS_PER_EPOCH + 1, 3, 9, 10));
    tracker.onHead(head(upgradeSlot - 1, 1, 9, 10));
    tracker.onHead(head(upgradeSlot, 2, 10, 1));
    tracker.onHead(head(upgradeSlot + SLOTS_PER_EPOCH, 4, 1, 2));

    expect(tracker.getDependentRoot(root(3), upgradeSlot - 2)).toBe(root(9));
    expect(tracker.getDependentRoot(root(3), upgradeSlot)).toBe(root(3));
    expect(tracker.getDependentRoot(root(1), upgradeSlot)).toBe(root(1));
    expect(tracker.getDependentRoot(root(2), upgradeSlot + 1)).toBe(root(1));
    expect(tracker.getDependentRoot(root(2), upgradeSlot + SLOTS_PER_EPOCH)).toBe(root(1));
    expect(tracker.getDependentRoot(root(1), upgradeSlot + SLOTS_PER_EPOCH)).toBe(root(1));
    expect(tracker.getDependentRoot(root(4), upgradeSlot + SLOTS_PER_EPOCH + 1)).toBe(root(1));
    expect(tracker.getDependentRoot(root(4), upgradeSlot + 2 * SLOTS_PER_EPOCH)).toBe(root(2));
  });
});
