/** ADVERSARIAL (devnet test only): inclusive range of slots in which the `--adversarial.*` behaviors are active */
export type AdversarialActiveSlots = {from: number; to: number};

/** ADVERSARIAL (devnet test only): without a range every slot is active */
export function isAdversarialSlot(activeSlots: AdversarialActiveSlots | undefined, slot: number): boolean {
  return activeSlots === undefined || (slot >= activeSlots.from && slot <= activeSlots.to);
}
