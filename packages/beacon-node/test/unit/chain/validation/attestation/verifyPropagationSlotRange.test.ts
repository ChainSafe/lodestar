import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {AttestationErrorCode, GossipAction} from "../../../../../src/chain/errors/index.js";
import {IBeaconChain} from "../../../../../src/chain/index.js";
import {verifyPropagationSlotRange} from "../../../../../src/chain/validation/index.js";
import {Clock} from "../../../../../src/util/clock.js";

describe("verifyPropagationSlotRange - end of the deneb epoch window", () => {
  const config = createChainForkConfig(defaultConfig);
  const attestationEpoch = 3;
  const firstSlot = attestationEpoch * SLOTS_PER_EPOCH;
  const lastSlot = firstSlot + SLOTS_PER_EPOCH - 1;
  // Attestations can propagate during their own epoch and the next one, plus the clock disparity
  const lastValidTimeMs =
    (attestationEpoch + 2) * SLOTS_PER_EPOCH * config.SLOT_DURATION_MS + config.MAXIMUM_GOSSIP_CLOCK_DISPARITY;

  let abortController: AbortController;
  let chain: IBeaconChain;

  beforeEach(() => {
    vi.useFakeTimers({now: 0});
    abortController = new AbortController();
    const clock = new Clock({config, genesisTime: 0, signal: abortController.signal});
    chain = {config, clock} as unknown as IBeaconChain;
  });

  afterEach(() => {
    abortController.abort();
    vi.useRealTimers();
  });

  for (const slot of [firstSlot, lastSlot]) {
    it(`accepts slot ${slot} at the last millisecond`, () => {
      vi.setSystemTime(lastValidTimeMs);
      expect(() => verifyPropagationSlotRange(ForkName.deneb, chain, slot)).not.toThrow();
    });

    it(`ignores slot ${slot} one millisecond later`, () => {
      vi.setSystemTime(lastValidTimeMs + 1);
      expect(() => verifyPropagationSlotRange(ForkName.deneb, chain, slot)).toThrow(
        expect.objectContaining({
          action: GossipAction.IGNORE,
          type: expect.objectContaining({code: AttestationErrorCode.PAST_EPOCH}),
        })
      );
    });
  }
});
