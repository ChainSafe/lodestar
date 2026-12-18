import EventEmitter from "node:events";
import {Mocked, vi} from "vitest";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {Epoch, Slot} from "@lodestar/types";
import {IClock} from "../../src/util/clock.js";

/**
 * Mock clock that does not progress time unless calling setSlot()
 */
export class ClockStopped extends EventEmitter implements IClock {
  genesisTime = 0;
  private msIntoSlot = 0;

  constructor(private slot: Slot) {
    super();
  }

  get currentSlot(): Slot {
    return this.slot;
  }

  /** If it's too close to next slot, maxCurrentSlot = currentSlot + 1 */
  get currentSlotWithGossipDisparity(): Slot {
    return this.slot;
  }

  get currentEpoch(): Epoch {
    return computeEpochAtSlot(this.slot);
  }

  slotWithFutureTolerance(): Slot {
    return this.slot;
  }
  slotWithPastTolerance(): Slot {
    return this.slot;
  }

  /**
   * Check if a slot is current slot given MAXIMUM_GOSSIP_CLOCK_DISPARITY.
   */
  isCurrentSlotGivenGossipDisparity(slot: Slot): boolean {
    return slot === this.slot;
  }

  /**
   * Returns a promise that waits until at least `slot` is reached
   * Resolves when the current slot >= `slot`
   * Rejects if the clock is aborted
   */
  async waitForSlot(): Promise<void> {
    // Not used
  }

  /**
   * Return second from a slot to either toSec or now.
   */
  secFromSlot(): number {
    return 0;
  }

  /**
   * Return milliseconds from a slot to either toMs or now.
   */
  msFromSlot(): number {
    return this.msIntoSlot;
  }

  // MOCK Methods

  setSlot(slot: Slot): void {
    this.slot = slot;
  }

  /** Position the stopped clock within the current slot (default 0 = slot start) */
  setMsIntoSlot(ms: number): void {
    this.msIntoSlot = ms;
  }
}

export function getMockedClock(): Mocked<IClock> {
  return {
    get currentSlot() {
      return 0;
    },
    get currentEpoch() {
      return 0;
    },
    currentSlotWithGossipDisparity: vi.fn(),
    isCurrentSlotGivenGossipDisparity: vi.fn(),
    slotWithPastTolerance: vi.fn(),
    secFromSlot: vi.fn(),
    msFromSlot: vi.fn(),
    waitForSlot: vi.fn().mockResolvedValue(undefined),
    // consumers may subscribe to ClockEvent.slot / ClockEvent.epoch
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as Mocked<IClock>;
}
