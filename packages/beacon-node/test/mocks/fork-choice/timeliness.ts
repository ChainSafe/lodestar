import {ForkChoice} from "@lodestar/fork-choice";
import {BeaconBlock, IndexedAttestation, Slot} from "@lodestar/types";

/**
 * A specific forkchoice implementation to mark some blocks as timely or not.
 */
export class TimelinessForkChoice extends ForkChoice {
  /**
   * These need to be in the constructor, however we want to keep the constructor signature the same.
   * So they are set after construction in the test instead.
   */
  lateSlot: Slot | undefined;

  /**
   * This is to mark the `lateSlot` as not timely.
   */
  protected isBlockReceivedTimely(block: BeaconBlock, receiveDelayMs: number): boolean {
    if (block.slot === this.lateSlot) {
      return false;
    }

    return super.isBlockReceivedTimely(block, receiveDelayMs);
  }

  /**
   * Drop the votes of the `lateSlot`. A block received late misses the attestation deadline of its slot, so its
   * attesters vote for the parent instead.
   */
  onAttestation(attestation: IndexedAttestation, attDataRoot: string, forceImport?: boolean): void {
    if (attestation.data.slot === this.lateSlot) {
      return;
    }

    super.onAttestation(attestation, attDataRoot, forceImport);
  }
}
