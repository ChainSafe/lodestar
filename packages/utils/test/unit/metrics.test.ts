import {describe, expect, it, vi} from "vitest";
import {withObservedDuration, withObservedDurationAsync} from "../../src/metrics.js";

describe("metrics duration helpers", () => {
  it("withObservedDuration returns result and invokes endTimer", () => {
    const endTimer = vi.fn(() => 0.01);
    expect(withObservedDuration(endTimer, () => 42)).toBe(42);
    expect(endTimer).toHaveBeenCalledTimes(1);
  });

  it("withObservedDuration invokes endTimer even when fn throws", () => {
    const endTimer = vi.fn(() => 0.01);
    expect(() =>
      withObservedDuration(endTimer, () => {
        throw new Error("boom");
      })
    ).toThrow("boom");
    expect(endTimer).toHaveBeenCalledTimes(1);
  });

  it("withObservedDuration handles undefined endTimer", () => {
    expect(withObservedDuration(undefined, () => "ok")).toBe("ok");
  });

  it("withObservedDurationAsync resolves result and invokes endTimer", async () => {
    const endTimer = vi.fn(() => 0.02);
    await expect(withObservedDurationAsync(endTimer, async () => "async-ok")).resolves.toBe("async-ok");
    expect(endTimer).toHaveBeenCalledTimes(1);
  });

  it("withObservedDurationAsync invokes endTimer even when fn rejects", async () => {
    const endTimer = vi.fn(() => 0.02);
    await expect(
      withObservedDurationAsync(endTimer, async () => {
        throw new Error("async-boom");
      })
    ).rejects.toThrow("async-boom");
    expect(endTimer).toHaveBeenCalledTimes(1);
  });

  it("withObservedDurationAsync handles undefined endTimer", async () => {
    await expect(withObservedDurationAsync(undefined, async () => 7)).resolves.toBe(7);
  });
});
