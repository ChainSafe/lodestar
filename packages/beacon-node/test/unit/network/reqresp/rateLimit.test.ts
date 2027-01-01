import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {ForkName} from "@lodestar/params";
import {MAX_RATE_LIMIT_DELAY_MS} from "@lodestar/reqresp";
import {ZERO_HASH} from "../../../../src/constants/index.js";
import {rateLimitQuotas} from "../../../../src/network/reqresp/rateLimit.js";
import {ReqRespMethod, requestSszTypeByMethod} from "../../../../src/network/reqresp/types.js";

const config = createBeaconConfig(chainConfig, ZERO_HASH);

describe("network / reqresp / rateLimit getRequestCount", () => {
  const fork = ForkName.phase0;
  const quotas = rateLimitQuotas(fork, config);
  const sszTypes = requestSszTypeByMethod(fork, config);

  it("floors a zero-count BeaconBlocksByRange request to 1 token", () => {
    const type = sszTypes[ReqRespMethod.BeaconBlocksByRange];
    // defaultValue has count: 0 — a schema-valid request that asks for nothing
    const reqData = type.serialize(type.defaultValue());
    expect(quotas[ReqRespMethod.BeaconBlocksByRange].getRequestCount?.(reqData)).toBe(1);
  });

  it("floors an empty-list BeaconBlocksByRoot request to 1 token", () => {
    const type = sszTypes[ReqRespMethod.BeaconBlocksByRoot];
    // empty root list -> length 0
    const reqData = type.serialize(type.defaultValue());
    expect(quotas[ReqRespMethod.BeaconBlocksByRoot].getRequestCount?.(reqData)).toBe(1);
  });
});

describe("network / reqresp / rateLimit quotas", () => {
  it("replenishes a token within the max rate limit delay for methods charged one token per request", () => {
    for (const fork of Object.values(ForkName)) {
      for (const [method, {byPeer, getRequestCount}] of Object.entries(rateLimitQuotas(fork, config))) {
        if (byPeer === undefined || getRequestCount !== undefined) {
          continue;
        }
        expect(byPeer.quotaTimeMs / byPeer.quota, `${method} at ${fork}`).toBeLessThanOrEqual(MAX_RATE_LIMIT_DELAY_MS);
      }
    }
  });
});
