import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {RateLimiterGRCA} from "../../../src/rate_limiter/rateLimiterGRCA.js";

describe("rateLimiterGRCA", () => {
  let rateLimiter: RateLimiterGRCA<null>;
  const limit = 500;
  const limitTimeMs = 60 * 1000; // 1 min
  const msPerToken = limitTimeMs / limit;

  beforeEach(() => {
    vi.useFakeTimers();
    rateLimiter = RateLimiterGRCA.fromQuota({quotaTimeMs: limitTimeMs, quota: limit});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("consume()", () => {
    it("should charge a zero-token request, clamping it to 1", () => {
      rateLimiter.consume(null, 0);
      rateLimiter.consume(null, -1);
      expect(rateLimiter.msUntilAllowed(null, limit - 2)).toBe(0);
      expect(rateLimiter.msUntilAllowed(null, limit - 1)).toBe(msPerToken);
    });

    it("should count clamped zero-token requests against the quota until it is exhausted", () => {
      for (let i = 0; i < limit; i++) {
        expect(rateLimiter.msUntilAllowed(null, 0), `zero-token request ${i} should be allowed`).toBe(0);
        rateLimiter.consume(null, 0);
      }
      expect(rateLimiter.msUntilAllowed(null, 0)).toBe(msPerToken);
    });

    it("should leave the remaining tokens available", () => {
      rateLimiter.consume(null, limit - 10);
      expect(rateLimiter.msUntilAllowed(null, 10)).toBe(0);
      expect(rateLimiter.msUntilAllowed(null, 15)).toBe(5 * msPerToken);
    });

    it("should replenish the bucket after the quota time", () => {
      rateLimiter.consume(null, limit);
      expect(rateLimiter.msUntilAllowed(null, 10)).toBe(10 * msPerToken);
      vi.advanceTimersByTime(limitTimeMs);
      expect(rateLimiter.msUntilAllowed(null, limit)).toBe(0);
    });
  });

  describe("msUntilAllowed()", () => {
    it("should return 0 while tokens are available", () => {
      expect(rateLimiter.msUntilAllowed(null, limit)).toBe(0);
    });

    it("should not charge the tokens", () => {
      expect(rateLimiter.msUntilAllowed(null, limit)).toBe(0);
      expect(rateLimiter.msUntilAllowed(null, limit)).toBe(0);
    });

    it("should return the time to replenish the missing tokens", () => {
      rateLimiter.consume(null, limit);
      expect(rateLimiter.msUntilAllowed(null, 10)).toBe(10 * msPerToken);
      vi.advanceTimersByTime(4 * msPerToken);
      expect(rateLimiter.msUntilAllowed(null, 10)).toBe(6 * msPerToken);
    });

    it("should queue a request behind tokens that were charged ahead of time", () => {
      rateLimiter.consume(null, limit);
      rateLimiter.consume(null, 10);
      expect(rateLimiter.msUntilAllowed(null, 10)).toBe(20 * msPerToken);
    });

    it("should return Infinity for more tokens than a full bucket", () => {
      expect(rateLimiter.msUntilAllowed(null, limit + 1)).toBe(Infinity);
    });

    it("should return Infinity for a token count that is not a finite number", () => {
      expect(rateLimiter.msUntilAllowed(null, NaN)).toBe(Infinity);
      expect(rateLimiter.msUntilAllowed(null, Infinity)).toBe(Infinity);
    });
  });
});
