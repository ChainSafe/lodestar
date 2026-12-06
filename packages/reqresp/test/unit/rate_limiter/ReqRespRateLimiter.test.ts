import {PeerId} from "@libp2p/interface";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {MAX_RATE_LIMIT_DELAY_MS, ReqRespRateLimiter} from "../../../src/rate_limiter/ReqRespRateLimiter.js";
import {getValidPeerId} from "../../utils/peer.js";

describe("ReqRespRateLimiter", () => {
  const protocolID = "test_protocol";
  const quotaTimeMs = 10_000;
  const quota = 10;
  const msPerToken = quotaTimeMs / quota;
  const maxDelayedTokens = MAX_RATE_LIMIT_DELAY_MS / msPerToken;
  const onRateLimit = vi.fn();
  let peerId: PeerId;
  let rateLimiter: ReqRespRateLimiter;

  beforeEach(() => {
    vi.useFakeTimers();
    onRateLimit.mockClear();
    peerId = getValidPeerId();
    rateLimiter = new ReqRespRateLimiter({onRateLimit});
    rateLimiter.setRateLimits(protocolID, {byPeer: {quota, quotaTimeMs}});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should not delay requests within the quota", () => {
    expect(rateLimiter.reserve(peerId, protocolID, quota)).toBe(0);
    expect(onRateLimit).not.toHaveBeenCalled();
  });

  it("should delay requests over the quota until their tokens are replenished", () => {
    rateLimiter.reserve(peerId, protocolID, quota);
    expect(rateLimiter.reserve(peerId, protocolID, 1)).toBe(msPerToken);
    expect(rateLimiter.reserve(peerId, protocolID, 2)).toBe(3 * msPerToken);
    expect(onRateLimit).not.toHaveBeenCalled();
  });

  it("should refuse a request that cannot be served within the max delay, without charging it", () => {
    rateLimiter.reserve(peerId, protocolID, quota);
    expect(rateLimiter.reserve(peerId, protocolID, maxDelayedTokens + 1)).toBeNull();
    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith(peerId, protocolID);
    expect(rateLimiter.reserve(peerId, protocolID, maxDelayedTokens)).toBe(MAX_RATE_LIMIT_DELAY_MS);
  });

  it("should refuse a request for more tokens than the quota", () => {
    expect(rateLimiter.reserve(peerId, protocolID, quota + 1)).toBeNull();
    expect(onRateLimit).toHaveBeenCalledOnce();
  });

  it("should not charge the peer quota when the total quota refuses the request", () => {
    const totalQuotaTimeMs = MAX_RATE_LIMIT_DELAY_MS + 1000;
    rateLimiter.setRateLimits(protocolID, {
      byPeer: {quota: 2, quotaTimeMs: 100 * totalQuotaTimeMs},
      total: {quota: 1, quotaTimeMs: totalQuotaTimeMs},
    });
    expect(rateLimiter.reserve(peerId, protocolID, 1)).toBe(0);
    expect(rateLimiter.reserve(peerId, protocolID, 1)).toBeNull();

    vi.advanceTimersByTime(totalQuotaTimeMs);
    expect(rateLimiter.reserve(peerId, protocolID, 1)).toBe(0);
  });
});
