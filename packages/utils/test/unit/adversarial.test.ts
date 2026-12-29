import {describe, expect, it} from "vitest";
import {isAdversarialSlot} from "../../src/adversarial.js";

describe("isAdversarialSlot", () => {
  it("includes both ends of the range", () => {
    const activeSlots = {from: 96, to: 98};
    expect([95, 96, 97, 98, 99].filter((slot) => isAdversarialSlot(activeSlots, slot))).toEqual([96, 97, 98]);
  });

  it("is true for every slot without a range", () => {
    expect(isAdversarialSlot(undefined, 0)).toBe(true);
  });
});
